import { createHash } from 'node:crypto';
import { writeFile, rm } from 'node:fs/promises';
import { createTempDirectory } from '@steamharness/project-manifest/filesystem';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { postIm } from './im-inbox.ts';
import { imRecord, type StudioImSession } from './im-web-app.ts';
import {
  formValues,
  publicFields,
  type BotField,
  type BotWork,
  type Question,
} from './bot-protocol.mts';

type Dict = Record<string, unknown>;
type Turn = (input: Dict) => Promise<unknown>;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const maxImage = 8 * 1024 * 1024;

// Offsets are receipt keys on retry. Keep each individual IM message valid Unicode when stored as UTF-8.
function* messageParts(text: string) {
  for (let offset = 0; offset < text.length; ) {
    let end = Math.min(offset + 48_000, text.length);
    if (
      end < text.length &&
      text.charCodeAt(end - 1) >= 0xd800 &&
      text.charCodeAt(end - 1) <= 0xdbff &&
      text.charCodeAt(end) >= 0xdc00 &&
      text.charCodeAt(end) <= 0xdfff
    )
      end--;
    yield { offset, text: text.slice(offset, end), last: end === text.length };
    offset = end;
  }
}

export function imageType(b: Buffer) {
  if (b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (b[0] === 255 && b[1] === 216 && b[2] === 255) return 'image/jpeg';
  if (/^GIF8[79]a$/.test(b.toString('ascii', 0, 6))) return 'image/gif';
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
}
async function stageImages(session: StudioImSession, keys: string[], directory: string, signal: AbortSignal) {
  if (keys.length > 8 || !keys.every((k) => /^im-file:\/\/[a-f0-9]{24}$/.test(k)))
    throw new Error('Invalid images');
  const { fileList } = await postIm(session, '/files/urls', { fileList: keys }, signal);
  if (!Array.isArray(fileList) || fileList.length !== keys.length) throw new Error('Missing image');
  const images = [];
  for (const [i, key] of keys.entries()) {
    const row = imRecord(fileList[i]),
      id = key.slice(10);
    if (
      row.fileID !== key ||
      typeof row.tempFileURL !== 'string' ||
      !new RegExp(`^/api/files/content/${id}\\?expires=\\d+&signature=[a-f0-9]{64}$`).test(row.tempFileURL)
    )
      throw new Error('Invalid file URL');
    // Resolve inside the negotiated service space. Never fetch URLs supplied by the sender.
    const response = await fetch(session.binding.apiBaseUrl + row.tempFileURL.slice(4), {
      redirect: 'error',
      credentials: 'omit',
      signal,
    });
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxImage)
      throw new Error('Invalid image response');
    const reader = response.body.getReader(),
      chunks: Buffer[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxImage) throw new Error('Image too large');
        chunks.push(Buffer.from(value));
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const bytes = Buffer.concat(chunks),
      mimeType = imageType(bytes);
    if (!mimeType || mimeType !== response.headers.get('content-type')?.split(';')[0])
      throw new Error('Invalid image type');
    const path = join(directory, String(i));
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
    images.push({ key, path, mimeType });
  }
  return images;
}

export function questionFor(p: Dict, language = 'zh'): Question {
  const id = hash(String(p.id)),
    fields = publicFields(p.fields);
  if (p.kind === 'bot-credential' || p.kind === 'bot-credential-use') return {
    id, kind: 'local', fields: [],
    title: language.toLowerCase().startsWith('zh') ? '请在本机 Studio 处理凭据请求。不要在 IM 输入机密。'
      : 'Handle the credential request in local Studio. Do not enter secrets in IM.',
  };
  if (p.kind === 'tool-approval')
    return {
      id,
      kind: 'approval',
      title: `工具审批 · ${typeof p.tool === 'string' && /^[\w.-]{1,80}$/.test(p.tool) ? p.tool : 'Bot'}`,
      fields: [],
    };
  if (!Array.isArray(p.fields) || fields.length !== p.fields.length || (p.kind && p.kind !== 'user-input'))
    return { id, kind: 'local', title: '请在本机 Studio 中处理此请求。', fields: [] };
  return {
    id,
    kind: 'input',
    title: typeof p.title === 'string' && p.title.trim() ? p.title.slice(0, 500) : '请填写参数',
    fields,
  };
}

export function outputFor(raw: unknown, mode: BotWork['policy']['output'], finished: boolean) {
  const items = (Array.isArray(raw) ? raw : []).map(imRecord);
  // A later item is not a completion signal: a parallel step can appear while earlier text is still streaming.
  const visible = items.flatMap((v, i) => {
    const activity =
      v.activity === 'tool' ? '工具步骤' : v.activity === 'reasoning' ? '模型处理步骤' : undefined;
    const visibleText =
      typeof v.content === 'string' &&
      (!v.contentType || ['text', 'markdown'].includes(String(v.contentType))) &&
      (!v.kind || ['agent-answer', 'agent-text', 'agent-notice', 'agent-part'].includes(String(v.kind)))
        ? v.content
        : '';
    const text = activity ?? visibleText;
    return text.trim()
      ? [
          {
            key: hash(String(v.id || i)),
            text,
            folded: !!activity || v.collapsed === true,
            complete: v.complete === true,
            kind: v.kind,
          },
        ]
      : [];
  });
  const last =
    visible.filter((v) => !v.folded && v.kind !== 'agent-notice').at(-1) ??
    visible.filter((v) => !v.folded).at(-1);
  return {
    items:
      mode === 'final' ? [] : visible.filter((v) => (finished || v.complete) && (mode === 'all' || !v.folded)),
    final: finished && mode === 'final' ? last?.text : undefined,
  };
}

/** One reconciliation step per matched request. The persisted local user input is its durable receipt. */
export async function advanceBot(
  work: BotWork,
  fields: BotField[],
  session: StudioImSession,
  call: Turn,
  emit: (event: Dict) => Promise<void>,
  delivered: Set<string>,
  signal: AbortSignal,
  options?: { language: string; folderBot?: boolean; credentials?: boolean },
) {
  const target = { conversationId: work.conversation, requestId: work.id };
  const local = async (action: string, body: Dict = {}) => {
    signal.throwIfAborted();
    return imRecord(await call({ ...body, ...target, action,
      ...(options?.credentials && ['submit', 'recover', 'credential'].includes(action) && { allowBotCredentials: true }) }));
  };
  if (work.fresh) {
    await local('ensure', { title: work.title });
    await emit({ kind: 'done', text: '已开启新对话。' });
    return;
  }
  const turn = await local('turn');
  const finished = turn.status === 'success',
    failed = ['failed', 'aborted', 'paused', 'cancelled', 'timed_out'].includes(String(turn.status));
  if (work.runCard && !work.started && !finished && !failed && turn.stopping !== true) {
    // Publish readiness before model setup or attachment downloads can delay the turn.
    if (turn.status === 'missing') await local('ensure', { title: work.title });
    await emit({ kind: 'started' });
  }
  if (turn.stopping === true) {
    await local('stop');
    return;
  }
  if (turn.recovering === true && !turn.pending) {
    await local('recover');
    return;
  }
  if (turn.status === 'missing') {
    const params = formValues(work.policy.params, fields);
    const dir = work.input.images.length ? await createTempDirectory(tmpdir(), 'studio-im-image-') : undefined;
    try {
      const images = dir
        ? await stageImages(
            session,
            work.input.images,
            dir,
            AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
          )
        : undefined;
      await local('submit', { title: work.title, text: work.input.text, params, images });
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true });
    }
    return;
  }
  const output = outputFor(turn.items, work.policy.output, finished || failed);
  for (const item of output.items) {
    if (delivered.has(item.key)) continue;
    for (const part of messageParts(item.text))
      await emit({
        kind: 'output',
        item: `${item.key}:${part.offset}`,
        folded: item.folded,
        text: part.text,
      });
    delivered.add(item.key);
  }
  const pending = imRecord(turn.pending);
  if (typeof pending.id === 'string') {
    const question = questionFor(pending, options?.language);
    if (pending.kind === 'bot-credential' || pending.kind === 'bot-credential-use') {
      const status = options?.credentials ? pending.state ?? (await local('credential', { pendingId: pending.id })).status : 'unavailable';
      if (status === 'waiting' && work.question?.id !== question.id) await emit({ kind: 'question', question });
      else if (!['waiting', 'processing', 'changed'].includes(String(status))) {
        await local('stop');
        const text = (options?.language ?? 'zh').toLowerCase().startsWith('zh')
          ? '无法在本机处理凭据请求，本次运行已停止。请检查 Studio 中的凭据授权和项目运行时；不要在 IM 输入机密。'
          : 'The credential request could not be handled locally and the run was stopped. Check Studio credential access and the project runtime. Do not enter secrets in IM.';
        await emit({ kind: 'done', text, outcome: 'failed' });
      }
      return;
    }
    if (options?.folderBot && question.kind === 'approval') {
      await local('stop');
      const text = options.language.toLowerCase().startsWith('zh')
        ? '此文件夹 Bot 的工具操作需要在本机确认，已停止本次 IM 调用。'
        : 'This folder Bot needs local approval for a tool action. The IM run was stopped.';
      await emit({ kind: 'done', text, outcome: 'failed' });
      return;
    }
    if (work.answer?.id === question.id && work.question?.id === question.id && question.kind !== 'local') {
      const values: Dict =
        question.kind === 'approval'
          ? { approved: work.answer.values.approved === 'true' }
          : formValues(work.answer.values, question.fields);
      for (const f of question.fields) {
        if (!Object.hasOwn(values, f.name) || (f.type !== 'boolean' && f.type !== 'number')) continue;
        const convert = (value: unknown) => (f.type === 'boolean' ? value === 'true' : Number(value));
        const value = values[f.name];
        values[f.name] = Array.isArray(value) ? value.map(convert) : convert(value);
      }
      await local('resolve', { messageId: turn.messageId, pendingId: pending.id, values });
      // The CLI may still be parking its worker. Retain the one-time answer until a poll observes it consumed.
    } else if (work.question?.id !== question.id) await emit({ kind: 'question', question });
  } else if (finished || failed) {
    const text =
      turn.status === 'timed_out'
        ? 'Bot 运行超时，请稍后重试。'
        : failed
          ? 'Bot 运行未完成，请在本机 Studio 查看记录。'
          : (output.final ?? (delivered.size ? '' : 'Bot 已完成。'));
    let last = '';
    for (const part of messageParts(text)) {
      if (part.last) last = part.text;
      else await emit({ kind: 'final-part', item: String(part.offset), text: part.text });
    }
    await emit({ kind: 'done', text: last, ...(failed && { outcome: 'failed' }) });
  } else if (work.question) await emit({ kind: 'resumed', id: work.question.id });
}
