import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  createDisabledProjectConversationContext,
  createDisabledProjectTokenUsageContext,
  createProcessNode,
  extractProcessUrls,
  stripProcessAnsi,
  trimRollingText,
  type OutputItemStreamChunk,
} from "../index";
import { analyzeProjectScriptSource } from "../executor/rules";
import { createProjectRuntime } from "../executor/runtime";
import { createLocalOutputJournal } from "../runtime-storage/output-journal";
import { runStreamNode } from "../workflow/index";
import type { RunContext } from "../types/index";
import { createTestResources } from "./entry-test-resources";

function createTestContext(abortSignal?: AbortSignal): RunContext {
  const runtime = createProjectRuntime({ projectName: "process-test" });
  return {
    config: {},
    providers: {},
    ...createTestResources(),
    conversation: createDisabledProjectConversationContext(),
    tokenUsage: createDisabledProjectTokenUsageContext(),
    timers: runtime.timers,
    abortSignal,
    nodeHooks: runtime.runtimeNodeHooks,
  };
}

test("stripProcessAnsi, trimRollingText and extractProcessUrls normalize process logs", () => {
  assert.equal(stripProcessAnsi("\u001b[32mReady\u001b[0m\r\nLine 2\rLine 3"), "Ready\nLine 2\nLine 3");
  assert.deepEqual(
    extractProcessUrls("Local: http://0.0.0.0:5173/app\nNetwork: http://127.0.0.1:5173/."),
    ["http://localhost:5173/app", "http://127.0.0.1:5173/"],
  );
  const trimmed = trimRollingText("line1\nline2\nline3\nline4", 12);
  assert.equal(trimmed, "line3\nline4");
});

test("createProcessNode runs a persistent server with grandchildren, streams logs, and frees the port on abort", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "process-node-persistent-"));
  const serverScript = path.join(dir, "server.mjs");
  const launcherScript = path.join(dir, "launcher.mjs");
  await writeFile(
    serverScript,
    `
      import { createServer } from "node:http";
      const server = createServer((_req, res) => { res.end("ok"); });
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address();
        console.log("\\u001b[32mREADY\\u001b[0m http://127.0.0.1:" + port);
        setInterval(() => console.log("heartbeat tick"), 120);
      });
    `,
  );
  await writeFile(
    launcherScript,
    `
      import { spawn } from "node:child_process";
      const child = spawn(process.execPath, [${JSON.stringify(serverScript)}], { stdio: "inherit" });
      child.on("exit", (code) => process.exit(code ?? 0));
    `,
  );

  const controller = new AbortController();
  const context = createTestContext(controller.signal);
  const received: OutputItemStreamChunk[] = [];
  let serverUrl = "";
  let tickCount = 0;

  const node = createProcessNode({
    name: "dev-server",
    title: "Dev Server",
    command: process.execPath,
    args: [launcherScript],
    cwd: dir,
    persistent: true,
    flushIntervalMs: 20,
    gracefulStopMs: 500,
  });

  const previousOnChunk = context.nodeHooks?.onNodeChunk;
  context.nodeHooks = {
    ...context.nodeHooks,
    async onNodeChunk(event) {
      await previousOnChunk?.(event);
      const chunk = event.chunk as OutputItemStreamChunk;
      received.push(chunk);
      if (chunk.type === "output_item_delta" && typeof chunk.delta === "string") {
        const match = chunk.delta.match(/http:\/\/127\.0\.0\.1:\d+/);
        if (match && !serverUrl) serverUrl = match[0];
        if (chunk.delta.includes("heartbeat tick")) tickCount += 1;
      }
    },
  };

  try {
    const running = runStreamNode(node, undefined, context);
    const deadline = Date.now() + 8_000;
    while ((!serverUrl || tickCount < 2) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.ok(serverUrl, "Expected persistent server URL in streamed output");
    assert.ok(tickCount >= 2, "Expected continuous heartbeat logs while running");
    assert.ok(
      received.some(
        (chunk) =>
          chunk.type === "output_item_start" &&
          chunk.item.metadata?.kind === "process-log" &&
          chunk.item.metadata?.persistent === true,
      ),
    );
    assert.ok(
      received.some(
        (chunk) =>
          chunk.type === "output_item_delta" &&
          Array.isArray(chunk.item?.metadata?.urls) &&
          (chunk.item?.metadata?.urls as string[]).includes(serverUrl),
      ),
    );

    const response = await fetch(serverUrl);
    assert.equal(await response.text(), "ok");

    controller.abort(new Error("User stopped workflow"));
    await assert.rejects(() => running, /User stopped workflow|stopped/i);

    let closed = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        await fetch(serverUrl);
        await new Promise((resolve) => setTimeout(resolve, 50));
      } catch {
        closed = true;
        break;
      }
    }
    assert.equal(closed, true, "Expected grandchild HTTP server port to be closed after abort");
  } finally {
    controller.abort();
    await rm(dir, { recursive: true, force: true });
  }
});

test("createProcessNode bounds rolling output in memory and surfaces exit failures", async () => {
  const node = createProcessNode({
    name: "bounded",
    command: process.execPath,
    args: ["-e", "for (let i = 0; i < 60; i++) console.log('line-' + String(i).padStart(4, '0'));"],
    maxLogChars: 120,
    flushIntervalMs: 10,
  });
  const result = await runStreamNode(node, undefined, createTestContext());
  assert.equal(result.chunks.length, 1);
  assert.ok(result.output);
  assert.equal(result.output.exitCode, 0);
  assert.ok(result.output.output.length <= 120);
  assert.ok(result.output.output.includes("line-0059"));

  const failing = createProcessNode({
    name: "fail-cmd",
    command: process.execPath,
    args: ["-e", "console.error('boom'); process.exit(2);"],
  });
  await assert.rejects(() => runStreamNode(failing, undefined, createTestContext()), /exited with code 2/);
});

test("output journal trims rolling process-log items and skips unbounded delta event rows", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "output-journal-rolling-"));
  const db = new DatabaseSync(path.join(dir, "journal.sqlite"));
  try {
    const journal = createLocalOutputJournal(() => db);
    journal.append("run-1", {
      events: [
        {
          type: "node_chunk",
          chunk: {
            type: "output_item_start",
            item: {
              id: "proc-1",
              title: "Dev Server",
              content: "",
              contentType: "text",
              metadata: { kind: "process-log", rolling: true, maxContentLength: 64 },
            },
          },
        },
      ],
    });
    for (let i = 0; i < 30; i++) {
      journal.append("run-1", {
        events: [
          {
            type: "node_chunk",
            chunk: {
              type: "output_item_delta",
              itemId: "proc-1",
              delta: `log-entry-${String(i).padStart(3, "0")}\n`,
            },
          },
        ],
      });
    }
    const page = journal.page("run-1");
    assert.equal(page.items.length, 1);
    const content = String(page.items[0].content);
    assert.ok(content.length <= 64, `Expected content <= 64 chars, got ${content.length}`);
    assert.ok(content.includes("log-entry-029"));
    const details = journal.details("run-1");
    assert.equal(details.events.length, 1, "Rolling output_item_delta rows should not bloat run_output_events");
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("workflow static analysis recognizes createProcessNode as a standard process node", () => {
  const analysis = analyzeProjectScriptSource(`
    const devServer = steamharness.createProcessNode({
      name: "dev-server",
      title: "Dev Server",
      command: "npm",
      args: ["run", "dev"],
      persistent: true,
    });

    export const workflow = steamharness.defineProject({
      name: "web-dev",
      async run(input, context) {
        const result = await steamharness.runStreamNode(devServer, input, context);
        return result.output!;
      },
    });
  `);

  assert.equal(analysis.structureNodes[0]?.factory, "createProcessNode");
  assert.equal(analysis.structureNodes[0]?.standardName, "process");
});
