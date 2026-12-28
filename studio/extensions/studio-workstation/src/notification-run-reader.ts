import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectAvatarDataUrl } from '@steamharness/project-card-metadata/avatar';
import { readProjectInfo, resolveProjectName } from '@steamharness/project-info';
import { PROJECT_UUID_PATTERN } from '@steamharness/project-manifest';
import { localEntryDirectory, localProjectDirectory, readProjectDeclarationFromDirectory } from '@steamharness/project-manifest/node';
import { noticeLabel, type LocalNotice } from './notification-store';
import { beneath, readDatabase } from './project-usage-reader';

export interface RunPresentation {
  project?: string;
  entry?: string;
  title?: string;
  avatarUrl?: string;
  scope?: string;
  turnId?: string;
}

async function projectCard(uri: string, ref: string, entryId: string, language: string): Promise<RunPresentation> {
  const location = new URL(uri);
  if (location.protocol !== 'file:' || location.host) return {};
  const manifest = await readProjectDeclarationFromDirectory(fileURLToPath(location));
  const entry = manifest.entries.find(candidate => candidate.entryId === entryId);
  if (manifest.projectId !== ref.toLowerCase() || !entry) return {};
  const primary = manifest.entries.find(candidate => candidate.entryId === manifest.defaultEntry) ?? entry;
  return {
    project: noticeLabel(resolveProjectName(manifest.name, readProjectInfo(manifest), language)),
    entry: noticeLabel(resolveProjectName(entry.name, readProjectInfo(entry), language)),
    avatarUrl: projectAvatarDataUrl(manifest.projectCard ?? primary.projectCard, primary.type),
  };
}

const workspaceKey = /^[a-f0-9]{64}$/;

// Older notices did not record the assistant workspace or folder Bot instance. Only consider
// this account's copies of this entry, and require both the conversation and the exact turn.
async function legacyScopes(storage: string, root: string): Promise<string[]> {
  const scopes: string[] = [];
  for (const kind of ['workspaces', 'instances']) {
    const directory = path.join(root, kind);
    if (!(await beneath(storage, directory))?.isDirectory()) continue;
    for (const item of await readdir(directory, { withFileTypes: true })) {
      if (!item.isDirectory() || !(kind === 'workspaces' ? workspaceKey : PROJECT_UUID_PATTERN).test(item.name)) continue;
      scopes.push(kind + '/' + item.name);
      if (scopes.length === 32) return scopes;
    }
  }
  return scopes;
}

async function historyEntry(storage: string, target: NonNullable<LocalNotice['target']>): Promise<RunPresentation | undefined> {
  const { ref, entry, id, session, labels } = target;
  if (!ref || !entry || !id || labels?.schedule) return;
  const base = localEntryDirectory(storage, ref, entry);
  const project = localProjectDirectory(storage, ref);
  const find = async (scope: string) => {
    if (scope) {
      const [kind, key, extra] = scope.split('/');
      if (extra !== undefined || !key || !(kind === 'workspaces' ? workspaceKey.test(key)
        : kind === 'instances' && PROJECT_UUID_PATTERN.test(key))) return;
    }
    const directory = scope ? path.join(project, scope, 'entries', entry) : base;
    return readDatabase<RunPresentation | undefined>(storage, path.join(directory, 'runtime', 'history.sqlite'), undefined, db => {
      // The run frame identifies the assistant message. The CLI scrolls to its session request ID.
      const row = session
        ? db.prepare(`SELECT substr(json_extract(record,'$.state.title'),1,320) AS title,
            coalesce(json_extract(msg.value,'$.value.sessionRequestId'),json_extract(msg.value,'$.value.id')) AS turn
          FROM history AS h, json_each(h.record,'$.messages') AS msg
          WHERE h.kind='conversation' AND h.key=? AND h.deleted=0 AND json_valid(h.record)
            AND json_extract(msg.value,'$.value.role')='assistant'
            AND coalesce(json_extract(msg.value,'$.value.runId'),json_extract(msg.value,'$.value.id'),msg.value->>'id')=?
          LIMIT 1`).get(session, id)
        : db.prepare(`SELECT substr(json_extract(record,'$.state.title'),1,320) AS title
          FROM history WHERE kind='run' AND key=? AND deleted=0 AND json_valid(record)`).get(id);
      if (!row) return;
      const title = noticeLabel(row.title);
      return { scope, title: title !== id && title !== session ? title : undefined,
        turnId: typeof row.turn === 'string' && PROJECT_UUID_PATTERN.test(row.turn) ? row.turn : undefined };
    }).catch(() => undefined);
  };
  const matched = await find(labels?.scope ?? '');
  if (matched || labels || !session) return matched;
  for (const scope of await legacyScopes(storage, project)) {
    const candidate = await find(scope);
    if (candidate) return candidate;
  }
  return;
}

/** Runs in the existing read-only history worker. Never send records, message text, arguments or traces to the inbox. */
export async function readRunPresentations({ storage, rows, language }: { storage: string; rows: LocalNotice[]; language: string }) {
  const cards = new Map<string, Promise<RunPresentation>>();
  const results: RunPresentation[] = [];
  for (const { target, uri } of rows) {
    if (target?.type !== 'run' || !target.ref || !target.entry || !uri) { results.push({}); continue; }
    const key = JSON.stringify([uri, target.ref, target.entry]);
    let card = cards.get(key);
    if (!card) {
      card = projectCard(uri, target.ref, target.entry, language).catch(() => ({}));
      cards.set(key, card);
    }
    const history = await historyEntry(storage, target).catch(() => undefined);
    results.push({ ...await card, ...history });
  }
  return results;
}
