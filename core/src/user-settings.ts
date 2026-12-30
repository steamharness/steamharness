import { getProjectConfiguration } from "./configuration";
import { AsyncLocalStorage } from "node:async_hooks";
import { AGENT_PERMISSION_POLICIES, type AgentPermissionPolicy } from "./agent/types";
import { AGENT_MODELS_CONFIGURATION_KEY, isPersistentTarget, parseAgentModels, parseContextWindowOptions, parseCustomModelAttributes, type AgentModelAttributes, type ConfiguredAgentModel } from "@steamharness/project-configuration";

/** A user model reference or third-party connection accepted by the execution host. */
export type UserAgentModel = ConfiguredAgentModel;

/** Display-only built-in model without active quota or plan. Never selectable for execution. */
export interface UnavailableSystemModel {
  readonly model: string;
  readonly name: string;
  readonly temporarilyUnavailable?: true;
}

/** User preferences supplied by the execution host, separate from project configuration. */
export interface UserSettings {
  readonly agent: {
    readonly permissionPolicy: AgentPermissionPolicy;
    /** Ordered host models; [] means settings are supported but empty. Omit to use project models. */
    readonly models?: readonly Readonly<UserAgentModel>[];
    readonly modelAttributes?: Readonly<Record<string, Readonly<AgentModelAttributes>>>;
    readonly unavailableSystemModels?: readonly Readonly<UnavailableSystemModel>[];
  };
}

const defaults: UserSettings = Object.freeze({ agent: Object.freeze({ permissionPolicy: "auto" as const }) });
const scope = new AsyncLocalStorage<UserSettings>();

/** The current execution's immutable user settings. Without a host, defaults to auto approve. */
export function getUserSettings(): UserSettings {
  return scope.getStore() ?? defaults;
}

/** Hosts with a fixed permission mode opt in explicitly; a missing host is not an opt-in. */
export function getHostUserSettings(): UserSettings | undefined {
  return scope.getStore();
}

/** Validate host input and copy only supported settings; never retain a caller's mutable object. */
export function parseUserSettings(value: unknown): UserSettings {
  const settings = value as Partial<UserSettings> | null;
  if (!settings || typeof settings !== "object" || Array.isArray(settings) ||
    !settings.agent || typeof settings.agent !== "object" || Array.isArray(settings.agent) ||
    !AGENT_PERMISSION_POLICIES.some(policy => policy === settings.agent?.permissionPolicy)) {
    throw new TypeError("Invalid user settings: agent.permissionPolicy must be read-only, workspace, or auto.");
  }
  const models = settings.agent.models === undefined ? undefined
    : Object.freeze(parseUserModels(settings.agent.models).map(model => Object.freeze(model)));
  const attributes = parseCustomModelAttributes(settings.agent.modelAttributes, models ?? []);
  // System model metadata is display-only. Execution always checks the live
  // credential catalogue. Never copy endpoints or custom overrides from it.
  for (const model of models ?? []) {
    if (model.source !== "system") continue;
    const source = settings.agent.modelAttributes?.[model.id];
    if (!source) continue;
    const display: AgentModelAttributes = {};
    const persistent = source.thinkingLevelMap?.persistent;
    if (persistent === null || isPersistentTarget(persistent)) display.thinkingLevelMap = { persistent };
    if (typeof source.contextWindow === "number" && Number.isSafeInteger(source.contextWindow) && source.contextWindow > 0 && source.contextWindow <= 100_000_000) {
      display.contextWindow = source.contextWindow;
    }
    if (source.contextWindowOptions !== undefined) {
      try { display.contextWindowOptions = parseContextWindowOptions(source.contextWindowOptions); }
      catch { /* Ignore invalid display metadata. */ }
    }
    if (source.cost && typeof source.cost === "object" && !Array.isArray(source.cost)) {
      const { input, output, cacheRead, cacheWrite } = source.cost;
      if ([input, output, cacheRead, cacheWrite].every(value => typeof value === "number" && Number.isFinite(value) && value >= 0)) {
        display.cost = { input, output, cacheRead, cacheWrite };
      }
    }
    if (Object.keys(display).length) attributes[model.id] = display;
  }
  for (const entry of Object.values(attributes)) {
    Object.freeze(entry.input);
    Object.freeze(entry.cost);
    Object.freeze(entry.contextWindowOptions);
    Object.freeze(entry.thinkingLevelMap);
    Object.freeze(entry);
  }
  const unavailableSystemModels = parseUnavailableSystemModels(settings.agent.unavailableSystemModels, models);
  return Object.freeze({ agent: Object.freeze({ permissionPolicy: settings.agent.permissionPolicy,
    ...(models === undefined ? {} : { models }),
    ...(Object.keys(attributes).length ? { modelAttributes: Object.freeze(attributes) } : {}),
    ...(unavailableSystemModels?.length ? { unavailableSystemModels } : {}) }) });
}

function parseUnavailableSystemModels(
  value: unknown,
  models?: readonly Readonly<UserAgentModel>[],
): readonly Readonly<UnavailableSystemModel>[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const executable = new Set((models ?? []).filter(entry => entry.source === "system").map(entry => entry.model));
  const seen = new Set<string>();
  const parsed: Readonly<UnavailableSystemModel>[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const model = typeof entry.model === "string" ? entry.model.trim() : "";
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (!model || model.length > 200 || /[\0\r\n]/u.test(model)) continue;
    if (executable.has(model) || seen.has(model)) continue;
    const label = name && name.length <= 200 && !/[\0\r\n]/u.test(name) ? name : model;
    seen.add(model);
    parsed.push(Object.freeze({
      model,
      name: label,
      ...(entry.temporarilyUnavailable === true ? { temporarilyUnavailable: true as const } : {}),
    }));
    if (parsed.length >= 200) break;
  }
  return parsed.length ? Object.freeze(parsed) : undefined;
}

/** The account catalogue is not subject to the saved custom-model limit. */
function parseUserModels(value: unknown): UserAgentModel[] {
  if (!Array.isArray(value)) return parseAgentModels(value);
  const ids = new Set<string>();
  let customCount = 0;
  return value.map(entry => {
    const model = parseAgentModels([entry])[0]!;
    if (ids.has(model.id)) throw new TypeError("User model IDs must be unique.");
    ids.add(model.id);
    if (model.source === "third-party" && ++customCount > 100) {
      throw new TypeError("User settings accept at most 100 custom models.");
    }
    return model;
  });
}

/** Scalar defaults for user-bound project parameters; credentials never enter parameter metadata. */
export function userSettingParamDefault(key: "agent.permissionPolicy" | "agent.model"): string {
  const { agent } = getUserSettings();
  if (key === "agent.permissionPolicy") return agent.permissionPolicy;
  const configuration = getProjectConfiguration();
  const models = agent.models ?? parseAgentModels(configuration?.values[AGENT_MODELS_CONFIGURATION_KEY] ?? []);
  return models.find(model => configuration?.agentModelPolicy?.allowThirdParty !== false || model.source === "system")?.id ?? "";
}

/** Run host work in an isolated settings snapshot, including asynchronous descendants. */
export function withUserSettings<T>(settings: UserSettings, run: () => T): T {
  return scope.run(parseUserSettings(settings), run);
}
