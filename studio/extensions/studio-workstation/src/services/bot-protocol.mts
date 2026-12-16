/** Wire types and validation shared by the matcher, IM client and desktop host. */
export const botPrefix = /^bot_[a-f0-9]{32}$/;
export const leaseMs = 45_000;
export const botPollWaitMs = 20_000;

const avatarPrefix = 'data:image/svg+xml,';
const avatarFrame =
  /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="8" fill="#[0-9a-f]{6}"\/><g transform="translate\(14 14\) scale\(1\.5\)" fill="none" stroke="#[0-9a-f]{6}" stroke-width="1\.7" stroke-linecap="round" stroke-linejoin="round">(.+)<\/g><\/svg>$/;
const avatarGeometry =
  /^(?:<(?:path|rect|circle|ellipse|polygon|line|polyline)(?: (?:d|points|x|y|x1|y1|x2|y2|cx|cy|r|rx|ry|width|height)="[0-9.eE, +\-AaCcHhLlMmQqSsTtVvZz]+")+\/>)+$/;

/** Accept only the Studio project avatar format: a fixed frame and inert Lucide geometry. */
export function botAvatarUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 4096 || !value.startsWith(avatarPrefix)) return;
  try {
    const svg = decodeURIComponent(value.slice(avatarPrefix.length));
    const glyph = avatarFrame.exec(svg)?.[1];
    if (glyph && avatarGeometry.test(glyph) && avatarPrefix + encodeURIComponent(svg) === value)
      return value;
  } catch {
    return;
  }
}

export type OutputMode = 'all' | 'text' | 'final';
export type Values = Record<string, string | string[]>;
export interface BotField {
  name: string;
  label: string;
  type: string;
  options?: string[];
  multiple?: boolean;
  required?: boolean;
}
export interface BotPolicy {
  params: Values;
  output: OutputMode;
  members: boolean;
}

export interface BotInput {
  text: string;
  images: string[];
}
export interface Question {
  id: string;
  kind: 'input' | 'approval' | 'local';
  title: string;
  fields: BotField[];
}
export interface BotWork {
  id: string;
  conversation: string;
  title: string;
  sender: string;
  group: string;
  input: BotInput;
  fresh: boolean;
  policy: BotPolicy;
  /** Report local conversation readiness, even if the matcher has not posted the card yet. */
  runCard?: true;
  started?: true;
  question?: Question;
  answer?: { id: string; values: Values };
}
export type InterruptedTurn = Pick<BotWork, 'id' | 'conversation'>;
export const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const privateName =
  /(?:password|secret|token|credential|api.?key|private.?key|auth.?key|access.?key|authorization|cookie|endpoint|base.?url|workdir|directory|path|command|shell|script|environment|^env$)/i;
/** Only form values cross this boundary, never CLI flags, defaults, environment or model credentials. */
export function publicFields(raw: unknown): BotField[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 64).flatMap((entry) => {
    const f = object(entry),
      name = String(f.name ?? ''),
      label = String(f.label || name).slice(0, 100);
    if (
      !/^[a-z][\w-]{0,48}$/i.test(name) ||
      ['constructor', 'prototype', '__proto__'].includes(name) ||
      privateName.test(name) ||
      privateName.test(label) ||
      /permission|approval|sandbox|provider|model|^tools?$|^agent(?:mode)?$/i.test(name) ||
      /密钥|密码|令牌|凭据|路径|脚本|权限|审批/.test(label) ||
      f.format ||
      f.sensitive ||
      f.secret ||
      f.userSetting ||
      f.fixedValue !== undefined ||
      f.command ||
      ['mode', 'slash'].includes(String(f.panel)) ||
      f.visible === false ||
      f.disabled
    )
      return [];
    if (Array.isArray(f.options) && f.options.some((option) => object(option).command)) return [];
    if (
      !['string', 'text', 'boolean', 'number', 'select', 'enum', 'option', 'positional'].includes(
        String(f.type),
      ) ||
      ['file', 'path', 'image', 'audio', 'password', 'secret'].includes(String(f.control))
    )
      return [];
    const options = Array.isArray(f.options)
      ? f.options
          .slice(0, 200)
          .map((v) => (typeof v === 'string' ? v : object(v).value))
          .filter((v): v is string => typeof v === 'string' && v.length <= 200)
      : undefined;
    return [
      {
        name,
        label,
        type: String(f.type),
        ...(options && { options }),
        ...(f.multiple === true && { multiple: true }),
        ...(f.required === true && { required: true }),
      },
    ];
  });
}
export function formValues(raw: unknown, fields: BotField[]): Values {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid form values');
  return Object.fromEntries(
    Object.entries(raw).map(([key, value]) => {
      const f = fields.find((field) => field.name === key),
        values: unknown[] = Array.isArray(value) ? value : [value];
      if (
        !f ||
        (Array.isArray(value) && !f.multiple) ||
        values.length > 100 ||
        values.some(
          (v) =>
            typeof v !== 'string' ||
            v.length > 4000 ||
            (f.options && !f.options.includes(v)) ||
            (f.type === 'boolean' && !['true', 'false'].includes(v)) ||
            (f.type === 'number' && (!v.trim() || !Number.isFinite(Number(v)))),
        )
      )
        throw new Error('Invalid form value');
      return [key, f.multiple ? (values as string[]) : (value as string)];
    }),
  );
}
