import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defineBot, defineProjectExecutor, inspectLocalProjectStructure, normalizeProjectParamDeclarations, parseProjectParamValues,
  validateProjectParamResolveResult, type BotParamDeclaration, type ParamDeclaration } from "../index";

const commands = [
  { command: "export", label: "Export conversation", action: { kind: "export" as const } },
  { command: "compact", label: "Summarize context", localizedLabel: { "zh-CN": "上下文总结" }, action: { kind: "prompt" as const, text: "/compact" } },
];

test("Conversation execution commands are independent of parameters and reject collisions", () => {
  const definition = { agent: { paramOptions: { fields: { plan: false as const } } }, params };
  assert.deepEqual(defineBot({ engine: "agent", ...definition, conversation: { commands } }).conversation?.commands, commands);
  for (const invalid of [
    {}, [{ ...commands[0], command: "/export" }], [commands[0], commands[0]], [{ ...commands[0], command: "plan" }],
    [{ ...commands[0], label: "" }], [{ ...commands[0], action: { kind: "shell", text: "ls" } }],
    [{ ...commands[1], action: { kind: "prompt", text: "" } }], [{ ...commands[0], localizedLabel: { en: false } }],
    [{ ...commands[0], action: { kind: "export", text: "wrong" } }],
  ]) { assert.throws(() => defineBot({ engine: "agent", ...definition, conversation: { commands: invalid as never } }), /Conversation commands/); }
});

test("Conversation folder selection is opt-in and statically validated", () => {
  assert.equal(defineBot({ engine: "agent" }).conversation?.folderSelection, undefined);
  assert.deepEqual(defineBot({ engine: "agent", conversation: { folderSelection: { enabled: true } } }).conversation?.folderSelection,
    { enabled: true });
  for (const invalid of [false, {}, { enabled: false }, { enabled: true, extra: true }]) {
    assert.throws(() => defineBot({ engine: "agent", conversation: { folderSelection: invalid as never } }), /folderSelection/);
  }
});

const params: BotParamDeclaration[] = [
  { kind: "slash", name: "agent", flag: "--agent", type: "string", defaultValue: "build", options: [
    { value: "build", label: "Build" }, { value: "plan", label: "Plan" },
  ] },
  { kind: "slash", name: "webSearch", flag: "--web-search", type: "boolean", command: "search", label: "Web search" },
];

test("Slash selectors and booleans share the ordinary parameter value and CLI protocol", () => {
  const normalized = normalizeProjectParamDeclarations(params);
  assert.deepEqual(normalized.layout?.actions, [{ kind: "slash", name: "agent" }, { kind: "slash", name: "webSearch" }]);
  assert.deepEqual(normalized.params.map(({ name, panel, defaultValue }) => ({ name, panel, defaultValue })), [
    { name: "agent", panel: "slash", defaultValue: "build" }, { name: "webSearch", panel: "slash", defaultValue: "false" },
  ]);
  assert.deepEqual(parseProjectParamValues(params, []), { agent: "build", webSearch: "false" });
  assert.deepEqual(parseProjectParamValues(params, ["--agent", "plan", "--web-search", "true"]), { agent: "plan", webSearch: "true" });
  assert.deepEqual(parseProjectParamValues(params, ["--agent", "build", "--web-search", "false"]), { agent: "build", webSearch: "false" });
});

test("Slash declarations reject ambiguous commands, invalid selectors and Workflow placement", () => {
  const selector = params[0];
  for (const bad of [
    { kind: "slash", name: "search", flag: "--search", type: "boolean", command: "plan" },
    { kind: "slash", name: "extra", flag: "--extra", type: "string", options: [{ value: "x", command: "plan" }] },
    { kind: "slash", name: "search", flag: "--search", type: "boolean", command: "/search" },
  ]) { assert.throws(() => normalizeProjectParamDeclarations([selector!, bad] as never), /Slash command/); }
  for (const patch of [
    { options: [] }, { defaultValue: "unknown" }, { type: "number" }, { multiple: true }, { control: "select" },
  ]) { assert.throws(() => normalizeProjectParamDeclarations([{ ...selector, ...patch }] as never), /Slash parameter/); }
  assert.throws(() => defineProjectExecutor({ projectType: "workflow", defaultEntrypoint: "run", entrypoints: [
    { id: "run", title: "Run", workflow: {} as never, params, createInput: () => ({}) },
  ] }), /only supported by Bot/);
});

test("Conversation footer definitions reject missing and contradictory parameter references", () => {
  for (const footer of [
    {}, [{ text: "Plan mode", param: "agent" }], [{ param: "missing" }], [{ text: "" }],
    [{ text: "Plan", when: { param: "missing", value: "plan" } }],
    [{ text: "Plan", localizedText: { en: false } }], [{ param: "agent", localizedText: { en: "Plan" } }],
  ]) {
    assert.throws(() => defineBot({ engine: "agent", agent: { paramOptions: { fields: { plan: false } } }, params,
      conversation: { footer: footer as never } }), /Conversation footer/);
  }
});

test("only a switchable Agent Plan field gets the default effect on approval", () => {
  const userInput = { hideComposer: false };
  const bot = defineBot({ engine: "agent", conversation: { userInput } });
  assert.deepEqual(bot.conversation?.userInput, { hideComposer: false, effects: [
    { when: { type: "agent-plan-approval", values: { decision: "approve" } }, params: { plan: "false" } },
  ] });
  assert.deepEqual(userInput, { hideComposer: false });
  assert.deepEqual(defineBot({ engine: "agent", conversation: { userInput: { effects: [] } } }).conversation?.userInput?.effects, []);
  for (const plan of [false, { fixedValue: "true" }] as const) {
    assert.equal(defineBot({ engine: "agent", agent: { paramOptions: { fields: { plan } } } }).conversation?.userInput, undefined);
  }
  assert.equal(defineBot({ engine: "llm", llm: {} }).conversation?.userInput, undefined);
});

test("Conversation user input configures composer visibility and generic parameter effects", () => {
  const userInput = { hideComposer: false, effects: [{ when: { type: "review", nodeName: "confirm", values: { accepted: true, tags: ["ready"] } }, params: { webSearch: "false" } }] };
  const definition = { agent: { paramOptions: { fields: { plan: false as const } } }, params };
  assert.deepEqual(defineBot({ engine: "agent", ...definition, conversation: { userInput } }).conversation?.userInput, userInput);
  for (const invalid of [
    [], { hideComposer: "yes" }, { effects: {} }, { effects: [{}] },
    { effects: [{ when: {}, params: { webSearch: "false" } }] },
    { effects: [{ when: { type: "" }, params: { webSearch: "false" } }] },
    { effects: [{ when: { title: "Confirm" }, params: { webSearch: "false" } }] },
    { effects: [{ when: { values: {} }, params: { webSearch: "false" } }] },
    { effects: [{ when: { values: { accepted: {} } }, params: { webSearch: "false" } }] },
    { effects: [{ when: { type: "review" }, params: {} }] },
    { effects: [{ when: { type: "review" }, params: { missing: "false" } }] },
    { effects: [{ when: { type: "review" }, params: { webSearch: false } }] },
    { effects: [{ when: { type: "review" }, params: { webSearch: "invalid" } }] },
    { effects: [{ when: { type: "review" }, params: { webSearch: null } }] },
  ]) { assert.throws(() => defineBot({ engine: "agent", ...definition, conversation: { userInput: invalid as never } }), /Conversation userInput/); }
});

test("resolved Slash options preserve aliases and reject conflicting or invalid commands", () => {
  const aliased = [{ ...params[0], defaultValue: "planning", options: [{ value: "planning", command: "plan" }] }, params[1]] as ParamDeclaration[];
  const result = { params: { agent: { resolvedOptions: [{ value: "planning", label: "Planning" }] } } };
  assert.deepEqual(validateProjectParamResolveResult(aliased, result), result);
  for (const option of [{ value: "search" }, { value: "other", command: "search" }, { value: "other", command: "/bad" }, { value: "other", command: 123 }]) {
    assert.throws(() => validateProjectParamResolveResult(params, { params: { agent: { resolvedOptions: [option] } } } as never), /[Cc]ommand/);
  }
});

test("static inspection carries Slash commands and conditional plain-text footers to hosts", async t => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), "workflow-composer-contract-"));
  t.after(() => rm(projectDir, { recursive: true, force: true }));
  await writeProjectFixture(path.join(projectDir, "package.json"), JSON.stringify({id:crypto.randomUUID(),version: "0.1.0", defaultEntry:"main",entries:[{entryId:"main",name:"Main",type:"bot",root:".",entry:"index.ts"}], name: "composer", type: "module" }));
  const footer = [{ text: "Plan mode", localizedText: { "zh-CN": "Plan 模式" }, when: { param: "agent", value: "plan" } }, { param: "webSearch" }];
  const userInput = { hideComposer: true, effects: [{ when: { type: "review", values: { accepted: true } }, params: { webSearch: "false" } }] };
  const source = (footerSource: string, inputSource = JSON.stringify(userInput)) => `
    const task = steamharness.defineProject({ name: "composer", run(input) { return input; } });
    export const executor = steamharness.defineBot({ engine: "agent", agent: { paramOptions: { fields: { plan: false } } },
      params: ${JSON.stringify(params)}, conversation: { commands: ${JSON.stringify(commands)}, footer: ${footerSource}, userInput: ${inputSource} } });`;
  await writeFile(path.join(projectDir, "index.ts"), source(JSON.stringify(footer)));
  const report = inspectLocalProjectStructure({ projectDir });
  assert.deepEqual(report.diagnostics.violations, []);
  assert.deepEqual(report.conversation?.footer, footer);
  assert.deepEqual(report.conversation?.commands, commands);
  assert.deepEqual(report.conversation?.userInput, userInput);
  assert.equal(report.params?.find(param => param.name === "webSearch")?.command, "search");
  assert.deepEqual(report.paramLayout?.actions?.filter(action => action.kind === "slash"), [{ kind: "slash", name: "agent" }, { kind: "slash", name: "webSearch" }]);
  for (const invalid of ['[{ param: "missing" }]', '[{ text: getFooterText() }]', '[{ text: "Plan", when: { param: "agent", value: true } }]']) {
    await writeFile(path.join(projectDir, "index.ts"), source(invalid));
    assert.throws(() => inspectLocalProjectStructure({ projectDir }), error => {
      const violations = (error as { metadata?: { violations?: { message: string }[] } }).metadata?.violations;
      return violations?.some(violation => /footer/.test(violation.message)) === true;
    });
  }
  for (const invalid of ['{ hideComposer: getVisibility() }', '{ effects: [{ when: { type: "review" }, params: { missing: "false" } }] }']) {
    await writeFile(path.join(projectDir, "index.ts"), source(JSON.stringify(footer), invalid));
    assert.throws(() => inspectLocalProjectStructure({ projectDir }), error =>
      (error as { metadata?: { violations?: { message: string }[] } }).metadata?.violations?.some(violation => /userInput/.test(violation.message)) === true);
  }
});

test("Conversation process folding validates runtime and static defaults without dropping false", async t => {
  const definition = {};
  for (const collapseIntermediate of [true, false, undefined]) {
    assert.equal(defineBot({ engine: "agent", ...definition, conversation: { collapseIntermediate } }).conversation?.collapseIntermediate, collapseIntermediate ?? true);
  }
  for (const value of [null, "true", {}, 1]) {
    assert.throws(() => defineBot({ engine: "agent", ...definition, conversation: { collapseIntermediate: value as never } }), /collapseIntermediate/);
  }
  const projectDir = await mkdtemp(path.join(os.tmpdir(), "conversation-presentation-"));
  t.after(() => rm(projectDir, { recursive: true, force: true }));
  await writeProjectFixture(path.join(projectDir, "package.json"), JSON.stringify({id:crypto.randomUUID(),version: "0.1.0", defaultEntry:"main",entries:[{entryId:"main",name:"Main",type:"bot",root:".",entry:"index.ts"}], name: "presentation", type: "module" }));
  const write = (value: string) => writeFile(path.join(projectDir, "index.ts"), `
    const task = steamharness.defineProject({ name: "presentation", run(input) { return input; } });
    export const executor = steamharness.defineBot({ engine: "agent", agent: { paramOptions: { fields: { plan: false } } },
      conversation: { collapseIntermediate: ${value} } });`);
  for (const enabled of [true, false]) {
    await write(String(enabled));
    assert.equal(inspectLocalProjectStructure({ projectDir }).conversation?.collapseIntermediate, enabled);
  }
  await writeFile(path.join(projectDir, "agent.ts"), `export const agent = steamharness.createAgentNode({});`);
  await write("false");
  assert.equal(inspectLocalProjectStructure({ projectDir }).conversation?.collapseIntermediate, false);
  await writeFile(path.join(projectDir, "index.ts"), `
    const task = steamharness.defineProject({ name: "presentation", run(input) { return input; } });
    export const executor = steamharness.defineBot({ engine: "agent", agent: { paramOptions: { fields: { plan: false } } } });`);
  assert.equal(inspectLocalProjectStructure({ projectDir }).conversation?.collapseIntermediate, true);
  await writeFile(path.join(projectDir, "index.ts"), 'import "./agent";\n' + await readFile(path.join(projectDir, "index.ts"), "utf8"));
  assert.equal(inspectLocalProjectStructure({ projectDir }).conversation?.collapseIntermediate, true);
  for (const invalid of ['"yes"', '{}', 'getPreference()']) {
    await write(invalid);
    assert.throws(() => inspectLocalProjectStructure({ projectDir }), error =>
      (error as { metadata?: { violations?: { message: string }[] } }).metadata?.violations?.some(violation => /collapseIntermediate/.test(violation.message)) === true);
  }
});

test("static inspection carries the opt-in folder selector to hosts", async t => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), "conversation-folder-selection-"));
  t.after(() => rm(projectDir, { recursive: true, force: true }));
  await writeProjectFixture(path.join(projectDir, "package.json"), JSON.stringify({
    id: crypto.randomUUID(), version: "0.1.0", defaultEntry: "main",
    entries: [{ entryId: "main", name: "Main", type: "bot", root: ".", entry: "index.ts" }],
    name: "folder-selection", type: "module",
  }));
  await writeFile(path.join(projectDir, "index.ts"), `
    const task = steamharness.defineProject({ name: "folder-selection", run(input) { return input; } });
    export const executor = steamharness.defineBot({ engine: "agent", conversation: { folderSelection: { enabled: true } } });`);
  assert.deepEqual(inspectLocalProjectStructure({ projectDir }).conversation?.folderSelection, { enabled: true });
});
