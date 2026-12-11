import { isDeepStrictEqual } from 'node:util';
import type { BotBinding, BotSettings, CredentialReference } from '../runtime-storage/bot-settings';
import { parseBotCredentialUse, type BotCredentialUse, type BotCredentialQueryObject as Args } from '../types/bot-credential-use';

function conflict(detail: string): never { throw new Error(`Bot binding conflict: ${detail}. No operation was started.`); }
function targetOf(use: BotCredentialUse): string | undefined {
  if (use.operation === 'command.run') return typeof use.args.program === 'string' ? use.args.program : undefined;
  if (use.operation === 'https.get-json' && typeof use.args.url === 'string') {
    try { return new URL(use.args.url).origin; } catch { return; }
  }
  if (use.operation.startsWith('ssh.') && typeof use.args.host === 'string') return `${use.args.host.toLowerCase()}:${use.args.port ?? 22}`;
  return typeof use.args.target === 'string' ? use.args.target : undefined;
}
function matches(rule: BotBinding, use: BotCredentialUse): boolean {
  const argv = use.args.argv;
  return !rule.argvPrefix || Array.isArray(argv) && rule.argvPrefix.every((arg, i) => argv[i] === arg);
}
function mapOf(input: unknown): Args {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) conflict('invalid argument mapping');
  return { ...input } as Args;
}

/** Resolve public descriptors before the host shows approval. The vault is never opened here. */
export function applyBotBindings(use: BotCredentialUse, store?: BotSettings, required?: string): BotCredentialUse {
  if (!store) { if (required !== undefined) conflict('the requested binding is unavailable'); return use; }
  if (use.operation === 'vault.list' && required === undefined) return use;
  const { variables, bindings } = store.effective();
  const target = targetOf(use);
  const candidates = [...bindings.entries()].filter(([, rule]) => rule.operation === use.operation && rule.target === target);
  const rules = candidates.filter(([, rule]) => matches(rule, use));
  if (required !== undefined && !rules.some(([name]) => name === required)) conflict('the requested binding does not match this target');
  if (use.name) {
    const usesAlias = (rule: BotBinding) => [rule.credential, ...Object.values(rule.environment ?? {})].some(name => {
      const variable = name && variables.get(name);
      return variable && 'credential' in variable && variable.credential.alias === use.name;
    });
    if ([...bindings.values()].some(rule => rule.operation === use.operation && usesAlias(rule)) && !rules.some(([, rule]) => usesAlias(rule))) conflict('the credential is bound to a different target');
  }
  if (!rules.length) {
    // The command adapter still needs to know a program has a configured identity when the argv prefix misses.
    return use.operation === 'command.run' && candidates.length
      ? parseBotCredentialUse({ ...use, args: { ...use.args, bound: true } }) : use;
  }
  const args = { ...use.args }, claimed = new Set<string>();
  let alias = use.name, kind: string | undefined;
  const get = (name: string) => variables.get(name) ?? conflict(`variable ${name} is missing`);
  const claim = (key: string) => { if (claimed.has(key)) conflict(`multiple bindings supply ${key}`); claimed.add(key); };
  const select = (ref: CredentialReference) => {
    if (alias !== undefined && alias !== ref.alias || kind !== undefined && kind !== ref.kind) conflict('different credentials were selected');
    alias = ref.alias; kind = ref.kind;
  };
  // Apply ordinary defaults first, independently of rule insertion order.
  for (const [, rule] of rules) for (const [key, name] of [...Object.entries(rule.parameters ?? {}), ...Object.entries(rule.constraints ?? {})]) {
    claim(`parameter ${key}`);
    const variable = get(name);
    if (!('value' in variable)) conflict(`parameter ${key} requires a public value`);
    if (!Object.hasOwn(args, key)) args[key] = variable.value;
    else if ((Object.hasOwn(rule.constraints ?? {}, key) || ['auth', 'passphraseAlias', 'fingerprint'].includes(key)) && !isDeepStrictEqual(args[key], variable.value)) conflict(`explicit ${key} disagrees with the binding`);
  }
  for (const [, rule] of rules) {
    for (const [flag, name] of Object.entries(rule.flags ?? {})) {
      claim(`flag ${flag}`);
      const variable = get(name), argv = args.argv;
      if (!('value' in variable) || typeof variable.value === 'object' || !Array.isArray(argv)) conflict(`flag ${flag} requires a public scalar and an argument list`);
      const separator = argv.indexOf('--'), index = separator < 0 ? argv.length : separator;
      if (!argv.slice(0, index).some(arg => arg === flag || typeof arg === 'string' && arg.startsWith(`${flag}=`))) {
        args.argv = [...argv.slice(0, index), `${flag}=${variable.value}`, ...argv.slice(index)];
      }
    }
    if (rule.credential) {
      const variable = get(rule.credential);
      if (!('credential' in variable)) conflict(`variable ${rule.credential} must reference a credential`);
      const ref = variable.credential;
      select(ref);
      if (use.operation === 'https.get-json') {
        const auth = args.auth === undefined ? { kind: ref.kind, scheme: 'bearer', ...(ref.field && { field: ref.field }) } : mapOf(args.auth);
        if (auth.kind !== ref.kind) conflict('HTTPS credential type differs');
        if (ref.field) {
          const fields = auth.scheme === 'bearer' ? [auth.field] : auth.scheme === 'basic' ? [auth.usernameField, auth.passwordField] : Object.values(mapOf(auth.headers));
          if (!fields.length || fields.some(field => field !== ref.field)) conflict('HTTPS credential field differs');
        }
        args.auth = auth;
      } else if (ref.field || use.operation.startsWith('ssh.') && ref.kind !== 'ssh-private-key') conflict('credential type or field is incompatible with this operation');
    }
    for (const [key, name] of Object.entries(rule.environment ?? {})) {
      claim(`environment ${key.toUpperCase()}`);
      const variable = get(name), env = mapOf(args.env), plain = mapOf(args.publicEnv);
      if ('credential' in variable) {
        const ref = variable.credential;
        select(ref);
        const field = ref.field ?? true;
        if ((ref.kind === 'structured' || ref.kind === 'access-key-pair') && !ref.field || Object.hasOwn(plain, key) || Object.hasOwn(env, key) && env[key] !== field) conflict(`credential mapping for ${key} differs`);
        env[key] = field; args.env = env;
      } else {
        if (Object.hasOwn(env, key)) conflict(`environment ${key} has both a value and a credential`);
        if (typeof variable.value === 'object') conflict(`environment ${key} requires a string, number or boolean`);
        if (!Object.hasOwn(plain, key)) plain[key] = String(variable.value);
        args.publicEnv = plain;
      }
    }
  }
  if (use.operation === 'command.run') args.bound = true;
  if (use.operation === 'command.run' && kind !== undefined) {
    if (args.kind !== undefined && args.kind !== kind) conflict('command credential type differs');
    args.kind = kind;
  }
  return parseBotCredentialUse({ ...use, ...(alias !== undefined && { name: alias }), args });
}
