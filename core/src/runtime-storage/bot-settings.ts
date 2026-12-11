import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isBotCredentialFieldName, parseBotCredentialSlot, type BotCredentialKind } from '../types/bot-credential';
import { validBotCredentialQueryData, type BotCredentialQueryData as Json } from '../types/bot-credential-use';

export type BotSettingCollection = 'variables' | 'bindings';
export type BotSettingScope = 'bot' | 'conversation';
export type CredentialReference = { alias: string; kind: BotCredentialKind | 'access-key-pair'; field?: string };
export type BotVariable = { value: Json } | { credential: CredentialReference };
export interface BotBinding {
  operation: string;
  target: string;
  argvPrefix?: string[];
  parameters?: Record<string, string>;
  /** Inputs that identify a destination or identity must agree with the caller. */
  constraints?: Record<string, string>;
  flags?: Record<string, string>;
  environment?: Record<string, string>;
  credential?: string;
}
export interface BotSettingSummary { name: string; scope: BotSettingScope; revision: string }
export interface BotSetting extends BotSettingSummary { definition: BotVariable | BotBinding }
export interface BotSettingsResult { entries?: BotSettingSummary[]; entry?: BotSetting | null }
export const BOT_SETTINGS_CHILD_VERSION = 1;
export interface BotSettings {
  /** A child running on this host conversation. Its numeric ID comes from the durable runtime. */
  forChild?(childId: number): BotSettings;
  manage(collection: BotSettingCollection, input: unknown, readOnly?: boolean): BotSettingsResult;
  /** One SQLite read snapshot for both layers and both collections. */
  effective(): { variables: Map<string, BotVariable>; bindings: Map<string, BotBinding> };
}

const namePattern = /^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,127}$/u;
const reserved = ['__proto__', 'prototype', 'constructor'];
function invalid(): never { throw new Error('Invalid Bot setting. Check the name, scope and definition.'); }
const object = (input: unknown): Record<string, unknown> => {
  if (!input || typeof input !== 'object' || Array.isArray(input) || ![null, Object.prototype].includes(Object.getPrototypeOf(input))) invalid();
  return input as Record<string, unknown>;
};
const nameOf = (value: unknown): string => typeof value === 'string' && namePattern.test(value) && !reserved.includes(value) ? value : invalid();
function only(input: Record<string, unknown>, keys: string[]) { if (Object.keys(input).some(key => !keys.includes(key))) invalid(); }
function mapping(input: unknown, location: 'parameter' | 'env' | 'flag') {
  const entries = Object.entries(object(input));
  if (!entries.length || entries.length > 16) invalid();
  const patterns = { env: /^[a-z_][a-z0-9_]{0,127}$/i, parameter: /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/, flag: /^--[a-zA-Z0-9][\w-]{0,63}$/ };
  return Object.fromEntries(entries.map(([key, name]) => {
    if (reserved.includes(key) || !patterns[location].test(key)) invalid();
    return [key, nameOf(name)];
  }));
}
function definition(collection: BotSettingCollection, input: unknown): BotVariable | BotBinding {
  const spec = object(input);
  if (!validBotCredentialQueryData(input) || Buffer.byteLength(JSON.stringify(input)) > 8192) invalid();
  if (collection === 'variables') {
    if (Object.hasOwn(spec, 'value')) { only(spec, ['value']); return { value: spec.value as Json }; }
    only(spec, ['credential']);
    const ref = object(spec.credential);
    only(ref, ['alias', 'kind', 'field']);
    const slot = parseBotCredentialSlot({ name: ref.alias, kind: ref.kind === 'access-key-pair' ? 'structured' : ref.kind });
    const alias = slot.name, kind = ref.kind === 'access-key-pair' ? ref.kind : slot.kind;
    if (ref.field !== undefined && ((kind !== 'structured' && kind !== 'access-key-pair') || !isBotCredentialFieldName(ref.field))) invalid();
    return { credential: { alias, kind, ...(typeof ref.field === 'string' && { field: ref.field }) } };
  }
  only(spec, ['operation', 'target', 'argvPrefix', 'parameters', 'constraints', 'flags', 'environment', 'credential']);
  const { operation, target, argvPrefix } = spec;
  if (typeof operation !== 'string' || !/^([a-z][a-z\d-]*\.)+[a-z][a-z\d-]*$/.test(operation) || operation.length > 96 || operation === 'vault.list'
    || typeof target !== 'string' || !target.trim() || target.length > 2048 || /[\x00-\x1f\x7f]/.test(target)) invalid();
  if (operation === 'https.get-json') {
    let url: URL; try { url = new URL(target); } catch { return invalid(); }
    if (url.protocol !== 'https:' || target !== url.origin) invalid();
  }
  if (argvPrefix !== undefined && (operation !== 'command.run' || !Array.isArray(argvPrefix) || !argvPrefix.length || argvPrefix.length > 16 || !argvPrefix.every(arg => typeof arg === 'string' && arg.length <= 512))) invalid();
  if ((spec.environment !== undefined || spec.flags !== undefined) && operation !== 'command.run') invalid();
  if (spec.parameters === undefined && spec.constraints === undefined && spec.flags === undefined && spec.environment === undefined && spec.credential === undefined) invalid();
  const parameters = spec.parameters !== undefined ? mapping(spec.parameters, 'parameter') : undefined;
  const constraints = spec.constraints !== undefined ? mapping(spec.constraints, 'parameter') : undefined;
  // Match the actual target before supplying any defaults. A binding cannot choose its own target.
  if (Object.keys({ ...parameters, ...constraints }).some(key => ['target', 'program', 'argv', 'url', 'host', 'port', 'env', 'publicEnv', 'kind', 'bound'].includes(key))) invalid();
  return { operation, target, ...(argvPrefix && { argvPrefix: argvPrefix as string[] }), ...(parameters && { parameters }), ...(constraints && { constraints }),
    ...(spec.flags !== undefined && { flags: mapping(spec.flags, 'flag') }),
    ...(spec.environment !== undefined && { environment: mapping(spec.environment, 'env') }), ...(spec.credential !== undefined && { credential: nameOf(spec.credential) }) };
}

export const BOT_SETTINGS_SCHEMA = `CREATE TABLE IF NOT EXISTS bot_settings (
  bot TEXT NOT NULL, conversation TEXT NOT NULL, collection TEXT NOT NULL, name TEXT NOT NULL,
  revision TEXT NOT NULL, definition TEXT NOT NULL, PRIMARY KEY(bot,conversation,collection,name));`;

// Root IDs are host-owned text. A reserved control separator keeps legacy root rows and child rows disjoint.
const childSeparator = '\u001f';
function childKey(owner: string, child: number) {
  if (!owner || owner.includes(childSeparator) || !Number.isSafeInteger(child) || child < 1) invalid();
  return `${owner}${childSeparator}${child}`;
}

/** Called inside the host history transaction when a view is removed or a fork becomes independent. */
export function reconcileConversationSettings(database: DatabaseSync, bot: string, key: string, previousOwner: string | undefined,
  previousChild: unknown, deleted: boolean) {
  if (deleted) {
    database.prepare('DELETE FROM bot_settings WHERE bot=? AND (conversation=? OR instr(conversation,?)=1)').run(bot, key, key + childSeparator);
  }
  if (!previousOwner || previousOwner === key || typeof previousChild !== 'number' || !Number.isSafeInteger(previousChild) || previousChild < 1) return;
  const previous = childKey(previousOwner, previousChild);
  if (!deleted) {
    // A concurrent edit made directly to the now-independent fork wins.
    database.prepare('UPDATE OR IGNORE bot_settings SET conversation=? WHERE bot=? AND conversation=?').run(key, bot, previous);
  }
  database.prepare('DELETE FROM bot_settings WHERE bot=? AND conversation=?').run(bot, previous);
}

/** bot and conversation come exclusively from the host. The empty layer holds Bot defaults. */
export function openBotSettings(db: () => DatabaseSync, bot: string, conversationId?: string): BotSettings {
  if (conversationId !== undefined && (!conversationId || conversationId.includes(childSeparator))) invalid();
  return settingsView(db, bot, conversationId);
}

function settingsView(db: () => DatabaseSync, bot: string, conversationId?: string): BotSettings {
  type Row = { name: string; conversation: string; revision: string; definition: string; collection: BotSettingCollection };
  const summary = (row: Row): BotSettingSummary => ({ name: row.name, scope: row.conversation ? 'conversation' : 'bot', revision: row.revision });
  const entry = (row: Row | undefined) => row ? { ...summary(row), definition: JSON.parse(row.definition) } as BotSetting : null;
  return {
    forChild(childId) { return settingsView(db, bot, childKey(conversationId ?? '', childId)); },
    manage(collection, raw, readOnly = false) {
      if (collection !== 'variables' && collection !== 'bindings') invalid();
      const request = object(raw);
      const { action, scope, expectedRevision } = request;
      const write = action === 'set' || action === 'delete';
      if (!write && action !== 'list' && action !== 'get') invalid();
      only(request, ['action', 'scope', ...(action !== 'list' ? ['name'] : []), ...(write ? ['expectedRevision'] : []), ...(action === 'set' ? ['definition'] : [])]);
      if (write && readOnly) throw new Error('Bot settings are read-only in this run.');
      const layer = scope ?? (write ? 'bot' : 'effective');
      if (layer !== 'bot' && layer !== 'conversation' && (write || layer !== 'effective')) invalid();
      if (layer === 'conversation' && !conversationId) throw new Error('This setting requires a current conversation.');
      const key = layer === 'conversation' ? conversationId! : '';
      const database = db();
      const selector = `bot=? AND collection=? AND ` + (layer === 'effective' ? 'conversation IN (?,?)' : 'conversation=?');
      const args = [bot, collection, key, ...(layer === 'effective' ? [conversationId ?? ''] : [])];
      if (action === 'list') {
        const rows = database.prepare(`SELECT name,conversation,revision FROM bot_settings WHERE ${selector} ORDER BY name,conversation`).all(...args) as Row[];
        return { entries: [...new Map(rows.map(row => [row.name, summary(row)])).values()] };
      }
      const name = nameOf(request.name);
      const read = () => database.prepare(`SELECT * FROM bot_settings WHERE ${selector} AND name=? ORDER BY conversation DESC LIMIT 1`).get(...args, name) as Row | undefined;
      if (action === 'get') return { entry: entry(read()) };
      if (expectedRevision !== undefined && expectedRevision !== null && typeof expectedRevision !== 'string') invalid();
      const spec = action === 'set' ? definition(collection, request.definition) : undefined;
      database.exec('BEGIN IMMEDIATE');
      try {
        const previous = read();
        if (expectedRevision !== undefined && expectedRevision !== (previous?.revision ?? null)) throw new Error('This Bot setting changed. Reload before editing.');
        if (spec) {
          if (!previous && Number(database.prepare(`SELECT count(*) AS n FROM bot_settings WHERE ${selector}`).get(...args)?.n) >= 128) throw new Error('This layer already contains 128 settings in this collection.');
          database.prepare(`INSERT INTO bot_settings(bot,collection,conversation,name,revision,definition) VALUES(?,?,?,?,?,?)
            ON CONFLICT(bot,conversation,collection,name) DO UPDATE SET revision=excluded.revision, definition=excluded.definition`).run(...args, name, randomUUID(), JSON.stringify(spec));
        } else database.prepare(`DELETE FROM bot_settings WHERE ${selector} AND name=?`).run(...args, name);
        const result = { entry: entry(read()) };
        database.exec('COMMIT'); return result;
      } catch (error) { database.exec('ROLLBACK'); throw error; }
    },
    effective() {
      const variables = new Map<string, BotVariable>(), bindings = new Map<string, BotBinding>();
      const rows = db().prepare('SELECT collection,name,definition FROM bot_settings WHERE bot=? AND conversation IN (?,?) ORDER BY conversation').all(bot, '', conversationId ?? '') as Row[];
      for (const row of rows) (row.collection === 'bindings' ? bindings : variables).set(row.name, JSON.parse(row.definition));
      return { variables, bindings };
    },
  };
}
