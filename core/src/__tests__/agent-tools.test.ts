import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Type, fauxToolCall, validateToolArguments } from "@earendil-works/pi-ai";
import { createPiRuntime } from "../agent/pi";
import { createSkillTools } from "../agent/skills";
import { createBuiltinAgentTools } from "../agent/tools";
import { llmSSE } from "./fixtures/llm-sse";

async function fixture(run: (tools: ReturnType<typeof createBuiltinAgentTools>, directory: string) => Promise<void>) {
  const directory = await mkdtemp(path.join(tmpdir(), "agent-tool-pages-"));
  try { await run(createBuiltinAgentTools({ Type, scope: { workdir: directory, allowedDirectories: [directory] } }), directory); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

test("sleep waits without shell access, validates its duration and cancels immediately", async () => {
  await fixture(async tools => {
    const sleep = tools.find(tool => tool.name === "sleep")!;
    const start = Date.now();
    const progress: unknown[] = [];
    const result = await sleep.execute("pause", { seconds: 0.025 }, undefined, update => { progress.push(update); });
    assert.ok(Date.now() - start >= 20);
    assert.match(JSON.stringify(result.content), /Waited 0.025 seconds/);
    const times = result.details as { wakeAt: number; endedAt: number };
    assert.ok(times.wakeAt >= start + 25); assert.ok(times.endedAt >= times.wakeAt - 1);
    assert.match(JSON.stringify(result.content), new RegExp(new Date(times.endedAt).toISOString().replaceAll('.', '\\.')));
    assert.equal(progress.length, 1);
    assert.match(JSON.stringify(progress), /Expected end:/);
    assert.ok(!JSON.stringify(progress).includes('"endedAt"'), "An expected deadline must not be labelled as actual completion");
    assert.equal((progress[0] as { details: { wakeAt: number } }).details.wakeAt, times.wakeAt);
    for (const seconds of [-1, Infinity, NaN, 3601, "180"]) {
      await assert.rejects(sleep.execute("invalid", { seconds }), /seconds between/);
    }
    const abort = new AbortController();
    const waiting = sleep.execute("stop", { seconds: 180 }, abort.signal);
    abort.abort();
    await assert.rejects(waiting, /abort/i);
    await assert.rejects(sleep.execute("already-stopped", { seconds: 180 }, abort.signal), /abort/i);
  });
});

test("configured Responses requests keep read pagination optional on the wire", async () => {
  await fixture(async tools => {
    const runtime = await createPiRuntime({ provider: "configured-test", model: "test", apiKind: "openai-responses",
      apiKey: "fixture", baseUrl: "https://example.test/v1" });
    const read = tools.find(tool => tool.name === "read")!;
    const requests: string[] = [];
    const response = await runtime.models.streamSimple(runtime.model, {
      messages: [{ role: "user", content: "Read the image", timestamp: 0 }], tools: [read],
    }, { fetch: async (_url, init) => {
      requests.push(String(init?.body));
      return llmSSE("openai-responses");
    } }).result();
    assert.equal(response.stopReason, "stop", response.errorMessage);
    assert.equal(requests.length, 1);
    const [tool] = JSON.parse(requests[0]!).tools;
    assert.equal(tool.strict, false);
    assert.deepEqual(tool.parameters.required, ["path"]);
  });
});

test("read returns a scoped raster as an image block, never binary text or an unbounded file", async () => {
  await fixture(async (tools, directory) => {
    const read = tools.find(tool => tool.name === "read")!;
    const file = path.join(directory, "Light mode (final).PNG");
    const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    await writeFile(file, data, "base64");
    const result = await read.execute("image", { path: path.basename(file) });
    assert.deepEqual(result.content, [{ type: "image", mimeType: "image/png", data }]);
    assert.deepEqual(result.details, { path: file, bytes: Buffer.byteLength(data, "base64") });
    const padded = { path: file, byteOffset: 0, offset: 1, limit: 1 };
    assert.deepEqual(await read.execute("padded", padded), result);
    assert.deepEqual(await read.execute("byte", { path: file, byteOffset: 12 }), result);
    assert.deepEqual(await read.execute("lines", { path: file, offset: 5, limit: 10 }), result);
    await assert.rejects(read.execute("outside", { ...padded, path: "../outside.png" }), /outside the directories/);
    await writeFile(file, "not an image");
    await assert.rejects(read.execute("invalid", padded), /not a supported/);
    await truncate(file, 11 * 1024 * 1024);
    await assert.rejects(read.execute("large", padded), /at most/);
  });
});

test("read ignores zero placeholders without confusing line ranges with raw text", async () => {
  await fixture(async (tools, directory) => {
    const read = tools.find(tool => tool.name === "read")!;
    const file = path.join(directory, "lines.txt");
    await writeFile(file, "one\ntwo\nthree");
    const lines = { path: file, offset: 2, limit: 1 };
    assert.deepEqual(await read.execute("padded", { ...lines, byteOffset: 0 }), await read.execute("lines", lines));
    for (const byteOffset of [0, 4]) {
      const bytes = { path: file, byteOffset };
      assert.deepEqual(await read.execute("padded", { ...bytes, offset: 0, limit: 0 }), await read.execute("bytes", bytes));
    }
    await assert.rejects(read.execute("offset", { path: file, offset: 0 }), /offset must be/);
    await assert.rejects(read.execute("limit", { path: file, byteOffset: 0, limit: -1 }), /limit must be/);
  });
});

test("read reaches requested lines beyond 8 MiB and bounds a long UTF-8 line with recoverable byte offsets", async () => {
  await fixture(async (tools, directory) => {
    const read = tools.find(tool => tool.name === "read")!;
    await writeFile(path.join(directory, "big.log"), `${"x".repeat(999)}\n`.repeat(9000) + "TAIL");
    const tail = await read.execute("tail", { path: "big.log", offset: 9001, limit: 1 });
    assert.match(tail.content[0]!.type === "text" ? tail.content[0].text : "", /^9001\tTAIL/);
    assert.equal((tail.details as { truncated: boolean }).truncated, false);

    const original = `开始${"中文😀".repeat(15000)}END`;
    await writeFile(path.join(directory, "minified.json"), original);
    let byteOffset = 0, recovered = "", pages = 0;
    do {
      const page = await read.execute("page", { path: "minified.json", byteOffset });
      const text = page.content[0]!.type === "text" ? page.content[0].text : "";
      assert.ok(Buffer.byteLength(text) <= 40_000);
      assert.equal(Buffer.from(text).toString(), text);
      const details = page.details as { nextByteOffset?: number; truncated: boolean };
      recovered += details.truncated ? text.slice(0, text.indexOf("\n… (truncated")) : text;
      pages++;
      if (!details.truncated) break;
      assert.ok(details.nextByteOffset! > byteOffset); byteOffset = details.nextByteOffset!;
    } while (pages < 100);
    assert.ok(pages > 1); assert.equal(recovered, original);
    await assert.rejects(() => read.execute("split", { path: "minified.json", byteOffset: 1 }), /UTF-8 character boundary/);
    await assert.rejects(() => read.execute("mixed", { path: "minified.json", byteOffset: 6, offset: 1 }), /without offset/);
    await assert.rejects(() => read.execute("bounds", { path: "big.log", offset: 99999 }), /beyond end/);
  });
});

test("shell output reports byte truncation without corrupting UTF-8 and preserves timeout diagnostics", async () => {
  await fixture(async tools => {
    const bash = tools.find(tool => tool.name === "bash")!;
    const command = `"${process.execPath}" -e "process.stdout.write(String.fromCodePoint(0x1f600).repeat(20000))"`;
    const result = await bash.execute("unicode", { command });
    const text = result.content[0]!.type === "text" ? result.content[0].text : "";
    assert.ok(Buffer.byteLength(text) <= 40_000);
    assert.equal(Buffer.from(text).toString(), text);
    assert.match(text, /output truncated/);
    assert.equal((result.details as { truncated: boolean }).truncated, true);
    await assert.rejects(() => bash.execute("timeout", {
      command: command.replace('))"', '));setInterval(()=>{},10000)"'), timeout: 1000,
    }), error => {
      assert.match(String(error), /output truncated/);
      assert.match(String(error), /timed out/);
      return true;
    });
  });
});

test("a shell call with an already aborted signal never starts the command", async () => {
  await fixture(async (tools, directory) => {
    const bash = tools.find(tool => tool.name === "bash")!;
    const abort = new AbortController(); abort.abort();
    await assert.rejects(() => bash.execute("aborted", { command: `"${process.execPath}" -e "require('fs').writeFileSync('unexpected','ran')"` }, abort.signal), /abort/i);
    await assert.rejects(() => readFile(path.join(directory, "unexpected")), /ENOENT/);
  });
});

test("model page placeholders use bounded defaults without changing required paths or offsets", async () => {
  await fixture(async (tools, directory) => {
    await writeFile(path.join(directory, "a.txt"), "match\n");
    await writeFile(path.join(directory, "b.txt"), "match\n");
    const skillTools = await createSkillTools({ Type, directories: [] });
    const cases: [string, Record<string, string | number>, Record<string, string>][] = [
      ["ls", { offset: 1 }, { path: "" }], ["grep", { pattern: "match", offset: 1 }, { path: " " }],
      ["find", { query: "txt", offset: 1 }, {}], ["skill", { action: "list" }, {}], ["read", { path: "b.txt" }, {}],
    ];
    for (const [name, args, padding] of cases) {
      const tool = [...tools, ...skillTools].find(tool => tool.name === name)!;
      const raw = Object.freeze({ ...args, ...padding, limit: 0 });
      const prepared = tool.prepareArguments!(raw);
      assert.deepEqual(prepared, args);
      const input = validateToolArguments(tool, fauxToolCall(name, prepared));
      assert.deepEqual(input, args);
      assert.deepEqual(await tool.execute("padded", input), await tool.execute("default", args));
    }
    const ls = tools.find(tool => tool.name === "ls")!;
    await assert.rejects(ls.execute("outside", ls.prepareArguments!({ path: "..", limit: 0 })), /outside the directories/);
    await assert.rejects(ls.execute("negative", ls.prepareArguments!({ limit: -1 })), /limit must be/);
    const read = tools.find(tool => tool.name === "read")!;
    await assert.rejects(read.execute("blank", read.prepareArguments!({ path: "", limit: 0 })), /path is required/);
    const bash = tools.find(tool => tool.name === "bash")!;
    for (const timeout of [-1, Infinity, 2 ** 31]) {
      await assert.rejects(bash.execute("timeout", { command: "exit 0", timeout }), /Invalid shell timeout/);
    }
  });
});

test("grep, find and ls report continuations instead of silently omitting matching entries", async () => {
  await fixture(async (tools, directory) => {
    await Promise.all(Array.from({ length: 5 }, (_, index) => writeFile(path.join(directory, `${index}.txt`), `match ${index}\n`)));
    for (const name of ["grep", "find", "ls"]) {
      const tool = tools.find(tool => tool.name === name)!;
      const params = name === "grep" ? { pattern: "match" } : name === "find" ? { query: ".txt" } : {};
      const results: string[] = [];
      let offset = 0;
      do {
        const page = await tool.execute("page", { ...params, limit: 2, offset });
        const text = page.content[0]!.type === "text" ? page.content[0].text : "";
        results.push(...text.split("\n").filter(line => !line.startsWith("…")));
        const details = page.details as { truncated: boolean; nextOffset?: number };
        if (!details.truncated) break;
        assert.ok(details.nextOffset! > offset); offset = details.nextOffset!;
      } while (offset < 10);
      assert.equal(results.length, 5); assert.equal(new Set(results).size, 5);
    }
    await writeFile(path.join(directory, "long.txt"), "match" + "中文😀".repeat(20_000));
    const page = await tools.find(tool => tool.name === "grep")!.execute("long", { pattern: "match", path: "long.txt" });
    const text = page.content[0]!.type === "text" ? page.content[0].text : "";
    assert.ok(Buffer.byteLength(text) <= 40_000); assert.match(text, /entry truncated; use read/);
  });
});
