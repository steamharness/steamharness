import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { BaseStreamNode } from "../base";
import {
  createOutputItem,
  createOutputItemChunk,
  type OutputItem,
  type OutputItemStreamChunk,
  type RunOutputPayload,
} from "../output/index";
import type { NodeContext, NodeMetadataInput } from "../../types/index";
import { HarnessError } from "../../workflow/errors";

export type ProcessOptionValue<Input, Value> =
  | Value
  | ((input: Input, context: NodeContext) => Promise<Value> | Value);

export interface ProcessNodeOptions<Input = unknown> {
  name?: string;
  title?: ProcessOptionValue<Input, string>;
  command: ProcessOptionValue<Input, string>;
  args?: ProcessOptionValue<Input, readonly string[]>;
  cwd?: ProcessOptionValue<Input, string | undefined>;
  env?: ProcessOptionValue<Input, Record<string, string | undefined> | undefined>;
  shell?: ProcessOptionValue<Input, boolean | string | undefined>;
  /**
   * Marks this process as a persistent long-running task (e.g. `npm run dev`).
   * The node runs continuously without a wall-clock deadline and streams logs
   * in real time until stopped or the process exits.
   */
  persistent?: boolean;
  /** Maximum characters retained in the rolling output buffer (default 200_000). */
  maxLogChars?: number;
  /** Coalescing interval in milliseconds for live output chunks (default 50). */
  flushIntervalMs?: number;
  /** Grace period in milliseconds before SIGKILL after SIGTERM on stop (default 3_000). */
  gracefulStopMs?: number;
  /** Preserve raw ANSI terminal escape sequences instead of stripping them (default false). */
  preserveAnsi?: boolean;
  /** Return normally instead of throwing when the process exits with a non-zero code. */
  allowNonZeroExit?: boolean;
  historyLimit?: number;
  metadata?: NodeMetadataInput;
}

export interface ProcessNodeResult extends RunOutputPayload {
  command: string;
  args: string[];
  cwd: string;
  pid?: number;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  persistent: boolean;
  output: string;
  urls: string[];
  durationMs: number;
  item: OutputItem;
}

interface ProcessExecutionState {
  command: string;
  args: string[];
  cwd: string;
  pid?: number;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  persistent: boolean;
  output: string;
  urls: string[];
  startedAtMs: number;
  durationMs: number;
  item: OutputItem;
}

const DEFAULT_MAX_LOG_CHARS = 200_000;
const DEFAULT_FLUSH_INTERVAL_MS = 50;
const DEFAULT_GRACEFUL_STOP_MS = 3_000;
const MAX_DETECTED_URLS = 10;

const ANSI_ESCAPE_PATTERN =
  // eslint-disable-next-line no-control-regex
  /\u001B(?:\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

const URL_PATTERN =
  /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|\[::\]|[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*):\d{1,5}(?:\/[^\s"'<>)\]]*)?/g;

export function stripProcessAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_PATTERN, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function trimRollingText(text: string, maxLength: number): string {
  if (!Number.isSafeInteger(maxLength) || maxLength <= 0 || text.length <= maxLength) {
    return text;
  }
  const start = text.length - maxLength;
  const newline = text.indexOf("\n", start);
  if (newline >= start && newline - start <= Math.min(2048, Math.floor(maxLength / 4))) {
    return text.slice(newline + 1);
  }
  return text.slice(start);
}

export function extractProcessUrls(text: string, existing: readonly string[] = []): string[] {
  const urls = [...existing];
  const seen = new Set(urls);
  for (const match of text.match(URL_PATTERN) ?? []) {
    if (urls.length >= MAX_DETECTED_URLS) break;
    const cleaned = match.replace(/[.,;:!?]+$/, "");
    let normalized = cleaned;
    try {
      const parsed = new URL(cleaned);
      if (parsed.hostname === "0.0.0.0" || parsed.hostname === "[::]") {
        parsed.hostname = "localhost";
        normalized = parsed.href;
      } else {
        normalized = parsed.href;
      }
      if (normalized.endsWith("/") && !cleaned.endsWith("/")) {
        normalized = normalized.slice(0, -1);
      }
    } catch {
      continue;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      urls.push(normalized);
    }
  }
  return urls;
}

export function createProcessNode<Input = unknown>(
  options: ProcessNodeOptions<Input>,
): BaseStreamNode<Input, OutputItemStreamChunk, ProcessNodeResult> {
  return new ProcessNode(options);
}

class ProcessNode<Input> extends BaseStreamNode<
  Input,
  OutputItemStreamChunk,
  ProcessNodeResult
> {
  private readonly options: ProcessNodeOptions<Input>;
  private readonly maxLogChars: number;
  private readonly flushIntervalMs: number;
  private readonly gracefulStopMs: number;
  private lastExecution?: ProcessExecutionState;

  constructor(options: ProcessNodeOptions<Input>) {
    const name = options.name?.trim() || "process";
    super({
      name,
      standardName: "process",
      historyLimit: options.historyLimit,
      metadata: {
        type: "process",
        title: typeof options.title === "string" ? options.title : name,
        ...options.metadata,
      },
    });
    this.options = options;
    this.maxLogChars = normalizePositiveInt(options.maxLogChars, DEFAULT_MAX_LOG_CHARS);
    this.flushIntervalMs = normalizePositiveInt(options.flushIntervalMs, DEFAULT_FLUSH_INTERVAL_MS);
    this.gracefulStopMs = normalizePositiveInt(options.gracefulStopMs, DEFAULT_GRACEFUL_STOP_MS);
  }

  accumulateChunk(chunks: OutputItemStreamChunk[], chunk: OutputItemStreamChunk): void {
    if (chunk.type === "output_item_start") {
      chunks.splice(0, chunks.length, {
        type: "output_item_start",
        item: {
          ...chunk.item,
          content: typeof chunk.item.content === "string"
            ? trimRollingText(chunk.item.content, this.maxLogChars)
            : chunk.item.content,
        },
      });
      return;
    }
    if (chunk.type === "output_item_delta") {
      const current = chunks[0];
      if (current?.type !== "output_item_start") return;
      const previous = typeof current.item.content === "string" ? current.item.content : "";
      const delta = typeof chunk.delta === "string" ? chunk.delta : "";
      const nextContent = delta ? trimRollingText(previous + delta, this.maxLogChars) : previous;
      const patch = chunk.item;
      current.item = {
        ...current.item,
        ...(patch?.title !== undefined ? { title: patch.title } : {}),
        ...(patch?.metadata !== undefined
          ? { metadata: { ...current.item.metadata, ...patch.metadata } }
          : {}),
        content: nextContent,
      };
    }
  }

  protected async *createStream(
    input: Input,
    context: NodeContext,
  ): AsyncIterable<OutputItemStreamChunk> {
    throwIfAborted(context.abortSignal, this.name);

    const command = (await resolveOption(this.options.command, input, context))?.trim();
    if (!command) {
      throw new HarnessError({
        type: "input_validation",
        message: `Process node "${this.name}" requires a non-empty command.`,
        nodeName: this.name,
      });
    }
    const rawArgs = (await resolveOption(this.options.args, input, context)) ?? [];
    const args = Array.from(rawArgs, (arg) => String(arg));
    const configuredCwd = await resolveOption(this.options.cwd, input, context);
    const cwd = configuredCwd ? path.resolve(configuredCwd) : process.cwd();
    const extraEnv = await resolveOption(this.options.env, input, context);
    const shell = await resolveOption(this.options.shell, input, context);
    const title = (await resolveOption(this.options.title, input, context))?.trim() || this.metadata.title || command;
    const persistent = this.options.persistent === true;
    const commandLine = formatCommandLine(command, args);
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();

    const env: NodeJS.ProcessEnv = { ...process.env };
    if (extraEnv) {
      for (const [key, value] of Object.entries(extraEnv)) {
        if (value === undefined) {
          delete env[key];
        } else {
          env[key] = value;
        }
      }
    }

    const detached = process.platform !== "win32";
    const child = spawn(command, args, {
      cwd,
      env,
      shell: shell ?? false,
      detached,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const item = createOutputItem({
      title,
      content: "",
      contentType: "text",
      collapsed: false,
      metadata: {
        kind: "process-log",
        command: commandLine,
        cwd,
        pid: child.pid,
        status: "running",
        persistent,
        startedAt,
        maxContentLength: this.maxLogChars,
        rolling: true,
        urls: [] as string[],
      },
    });

    let output = "";
    let urls: string[] = [];
    let buffered = "";
    let urlsChanged = false;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let spawnError: Error | undefined;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let closed = false;
    let aborted = false;

    const queue: OutputItemStreamChunk[] = [];
    let wake: (() => void) | undefined;
    const notify = () => {
      const resolve = wake;
      wake = undefined;
      resolve?.();
    };
    const enqueue = (chunk: OutputItemStreamChunk) => {
      queue.push(chunk);
      notify();
    };
    const flushBuffer = (metadataPatch?: Record<string, unknown>) => {
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      if (!buffered && !urlsChanged && !metadataPatch) return;
      const delta = buffered;
      buffered = "";
      const nextMetadata: Record<string, unknown> = { ...(metadataPatch ?? {}) };
      if (urlsChanged) {
        nextMetadata.urls = [...urls];
        urlsChanged = false;
      }
      enqueue(
        createOutputItemChunk({
          type: "output_item_delta",
          itemId: item.id,
          delta,
          ...(Object.keys(nextMetadata).length ? { item: { metadata: nextMetadata } } : {}),
        }),
      );
    };
    const scheduleFlush = () => {
      if (flushTimer !== undefined) return;
      flushTimer = setTimeout(() => {
        flushTimer = undefined;
        flushBuffer();
      }, this.flushIntervalMs);
    };
    const appendText = (raw: string) => {
      const text = this.options.preserveAnsi ? raw : stripProcessAnsi(raw);
      if (!text) return;
      output = trimRollingText(output + text, this.maxLogChars);
      buffered = trimRollingText(buffered + text, this.maxLogChars);
      const nextUrls = extractProcessUrls(text, urls);
      if (nextUrls.length !== urls.length) {
        urls = nextUrls;
        urlsChanged = true;
      }
      if (buffered.length >= 16_384) {
        flushBuffer();
      } else {
        scheduleFlush();
      }
    };

    const closePromise = new Promise<void>((resolve) => {
      child.once("error", (error) => {
        spawnError = error;
        closed = true;
        flushBuffer({ status: "failed", endedAt: new Date().toISOString() });
        notify();
        resolve();
      });
      child.once("close", (code, signal) => {
        exitCode = code;
        exitSignal = signal;
        closed = true;
        const status = aborted ? "stopped" : code === 0 ? "success" : "failed";
        flushBuffer({
          status,
          exitCode: code,
          signal,
          endedAt: new Date().toISOString(),
        });
        notify();
        resolve();
      });
    });

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => appendText(chunk));
    child.stderr?.on("data", (chunk: string) => appendText(chunk));

    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    const stopChild = () => {
      if (aborted) return;
      aborted = true;
      stopTimer = terminateProcessTree(child, detached, this.gracefulStopMs);
      notify();
    };
    context.abortSignal?.addEventListener("abort", stopChild, { once: true });
    if (context.abortSignal?.aborted) {
      stopChild();
    }

    yield createOutputItemChunk({
      type: "output_item_start",
      item: {
        ...item,
        metadata: {
          ...item.metadata,
          pid: child.pid,
        },
      },
    });

    try {
      while (true) {
        while (queue.length > 0) {
          yield queue.shift()!;
        }
        if (aborted) {
          await waitForClose(closePromise, this.gracefulStopMs + 1_000);
          throwIfAborted(context.abortSignal, this.name);
          throw new HarnessError({
            type: "execution_aborted",
            message: `Process "${commandLine}" stopped.`,
            nodeName: this.name,
          });
        }
        if (closed) {
          break;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }

      const durationMs = Math.max(0, Date.now() - startedAtMs);
      const finalItem: OutputItem = {
        ...item,
        content: output,
        metadata: {
          ...item.metadata,
          pid: child.pid,
          status: spawnError || exitCode !== 0 ? "failed" : "success",
          exitCode,
          signal: exitSignal,
          urls: [...urls],
          endedAt: new Date().toISOString(),
          durationMs,
        },
      };
      this.lastExecution = {
        command,
        args,
        cwd,
        pid: child.pid,
        exitCode,
        signal: exitSignal,
        persistent,
        output,
        urls: [...urls],
        startedAtMs,
        durationMs,
        item: finalItem,
      };

      yield createOutputItemChunk({ type: "output_item_end", itemId: item.id });

      if (spawnError) {
        throw new HarnessError({
          type: "node_execution",
          message: `Failed to start process "${commandLine}": ${spawnError.message}`,
          nodeName: this.name,
          cause: spawnError,
        });
      }

      if (exitCode !== 0 && !this.options.allowNonZeroExit) {
        const detail = exitSignal
          ? `terminated by signal ${exitSignal}`
          : `exited with code ${exitCode ?? "unknown"}`;
        throw new HarnessError({
          type: "node_execution",
          message: `Process "${commandLine}" ${detail}.`,
          nodeName: this.name,
          metadata: {
            command,
            args,
            cwd,
            exitCode,
            signal: exitSignal,
          },
        });
      }
    } finally {
      if (flushTimer !== undefined) clearTimeout(flushTimer);
      if (stopTimer !== undefined) clearTimeout(stopTimer);
      context.abortSignal?.removeEventListener("abort", stopChild);
      if (!closed) {
        const cleanupTimer = terminateProcessTree(child, detached, this.gracefulStopMs);
        await waitForClose(closePromise, this.gracefulStopMs + 1_000);
        if (cleanupTimer !== undefined) clearTimeout(cleanupTimer);
      }
      if (aborted && detached && child.pid) {
        killPosixGroup(child.pid, "SIGKILL");
      }
    }
  }

  finalize(): ProcessNodeResult {
    const execution = this.lastExecution;
    if (!execution) {
      return {
        errCode: 0,
        errMessage: "",
        items: [],
        command: "",
        args: [],
        cwd: process.cwd(),
        exitCode: null,
        signal: null,
        persistent: this.options.persistent === true,
        output: "",
        urls: [],
        durationMs: 0,
        item: createOutputItem({ title: this.name, content: "", contentType: "text" }),
      };
    }
    return {
      errCode: execution.exitCode === 0 || this.options.allowNonZeroExit ? 0 : 1,
      errMessage:
        execution.exitCode === 0 || this.options.allowNonZeroExit
          ? ""
          : `Process "${formatCommandLine(execution.command, execution.args)}" exited with code ${execution.exitCode ?? "unknown"}.`,
      items: [execution.item],
      command: execution.command,
      args: execution.args,
      cwd: execution.cwd,
      pid: execution.pid,
      exitCode: execution.exitCode,
      signal: execution.signal,
      persistent: execution.persistent,
      output: execution.output,
      urls: execution.urls,
      durationMs: execution.durationMs,
      item: execution.item,
    };
  }
}

async function resolveOption<Input, Value>(
  option: ProcessOptionValue<Input, Value> | undefined,
  input: Input,
  context: NodeContext,
): Promise<Value | undefined> {
  if (typeof option === "function") {
    return (option as (input: Input, context: NodeContext) => Promise<Value> | Value)(
      input,
      context,
    );
  }
  return option;
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : fallback;
}

function formatCommandLine(command: string, args: readonly string[]): string {
  return [command, ...args]
    .map((part) => (/\s/.test(part) ? JSON.stringify(part) : part))
    .join(" ");
}

function throwIfAborted(signal: AbortSignal | undefined, nodeName: string): void {
  if (!signal?.aborted) return;
  throw new HarnessError({
    type: "execution_aborted",
    message:
      signal.reason instanceof Error
        ? signal.reason.message
        : `Process node "${nodeName}" was stopped.`,
    nodeName,
    cause: signal.reason,
  });
}

function killPosixGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

function terminateProcessTree(
  child: ChildProcess,
  detached: boolean,
  gracefulStopMs: number,
): ReturnType<typeof setTimeout> | undefined {
  const pid = child.pid;
  if (!pid) {
    try {
      child.kill("SIGTERM");
    } catch {
      // Process already exited.
    }
    return undefined;
  }
  if (process.platform === "win32") {
    try {
      child.kill("SIGTERM");
    } catch {
      // Ignore if already exited.
    }
    const timer = setTimeout(() => {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => undefined);
    }, Math.min(gracefulStopMs, 1_000));
    timer.unref();
    return timer;
  }
  if (detached) {
    killPosixGroup(pid, "SIGTERM");
  } else {
    try {
      child.kill("SIGTERM");
    } catch {
      // Ignore if already exited.
    }
  }
  const timer = setTimeout(() => {
    if (detached) {
      killPosixGroup(pid, "SIGKILL");
    } else {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore if already exited.
      }
    }
  }, gracefulStopMs);
  timer.unref();
  return timer;
}

async function waitForClose(closePromise: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      closePromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
