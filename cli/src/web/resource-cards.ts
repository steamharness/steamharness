import { isConfigurationValue, type ConfigurationValues } from "@steamharness/project-configuration";
import { t } from './localization';
import type { OutputItem, Project } from './workflow-types';

export interface ResourceCardReference {
  cardId: string;
  sessionId?: string;
  messageId?: string;
  runId?: string;
}

export interface ResourceCard {
  id: string;
  kind: 'project' | 'browser' | 'file' | 'kanban' | 'run' | 'bot';
  title: string;
  target: Record<string, string>;
  itemId?: string;
  preview?: boolean;
  pinned?: boolean;
  entryLink?: true;
  params?: Record<string,unknown>;
  dependency?: {alias:string;bindingId:string;sourceRunId:string};
  kanban?: { mode: 'preview' | 'save'; values: ConfigurationValues };
}
const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const string = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined;

// Persist an entry reference, never a browser address, preview ticket or page instance.
const alias = (value:unknown) => typeof value==='string' && value!=='constructor' && /^[a-z][a-z0-9_-]{0,63}$/.test(value);
const runId = (value:unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
export function entryCardItem(project: Project, value: unknown, sourceRunId?:string): OutputItem | undefined {
  const card = record(value), target = record(card?.target);
  const dependency = record(card?.dependency);
  if (card?.dependency!==undefined && (!dependency || !runId(dependency.bindingId) || !alias(dependency.alias) || !sourceRunId)) return;
  if (card?.requestId!==undefined && !runId(card.requestId)) return;
  const run = card?.kind === 'run', bot = card?.kind === 'bot';
  if (card?.action !== 'upsert' || (run ? !runId(card.runId) : bot ? !runId(card.conversationId) : card.kind !== 'kanban') || target?.source !== 'current' || target.projectId !== project.id
    || !dependency && !project.entries.some(entry => entry.type === (run ? 'workflow' : bot ? 'bot' : 'kanban') && entry.entryId === target.entryId)
    || typeof card.cardId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(card.cardId)
    || typeof card.title !== 'string' || !card.title.trim() || card.title.length > 200) return;
  return {id:`entry-card:${card.cardId}`,contentType:'application/json',metadata:{kind:'entry-card'},
    content:{cardId:card.cardId,title:card.title,entryId:target.entryId,preview:card.preview !== false,
      ...(dependency && {dependency:{alias:dependency.alias,bindingId:dependency.bindingId,sourceRunId}}),
      ...(run ? {runId:card.runId} : bot ? {conversationId:card.conversationId,...(runId(card.requestId) && {requestId:card.requestId})} : record(card.params) && {params:card.params})}};
}

// Only the controller's saved references can supply entry links, never ordinary journal output.
export function runResourceItems(items: OutputItem[], entryCards: OutputItem[] = []): OutputItem[] {
  return [...items.filter(item => item.metadata?.kind !== 'entry-card'), ...entryCards];
}

// A saved get_entries result identifies a candidate, never a filesystem permission.
export function inspectedCardDirectory(items: OutputItem[], card: ResourceCard, assistantId: string): string | undefined {
  if (card.target.source !== 'local' || !['kanban', 'project'].includes(card.kind)) return;
  const index = items.findIndex((item, i) => (item.id ?? String(i)) === card.itemId);
  if (record(items[index]?.content)?.tool !== 'workflow-ui_present_card') return;
  for (let i = index - 1; i >= 0; i--) {
    const item = items[i]!, content = record(item.content);
    if (item.metadata?.partType !== 'tool' || content?.tool !== 'workflow-studio_get_entries' || content.status !== 'success') continue;
    const parts = record(content.output)?.content;
    if (!Array.isArray(parts) || parts.length !== 1) continue;
    const text = record(parts[0])?.text;
    if (typeof text !== 'string') continue;
    let run;
    try { run = record(JSON.parse(text)); } catch { continue; }
    const output = record(run?.output), value = record(output?.value);
    if (run?.projectId === assistantId && run.entryId === 'studio-control' && run.entrypointId === 'get_entries' && run.status === 'success'
      && output?.errCode === 0 && output.operation === 'studio.entries.get' && typeof value?.projectDir === 'string'
      && value.projectId === card.target.projectId && Array.isArray(value.entries)
      && value.entries.some(entry => record(entry)?.entryId === card.target.entryId)) return value.projectDir;
  }
}

// Core tool results carry the same resourceCard / present_card contract used by Desktop.
export function conversationResourceCards(items: OutputItem[], projectId: string, entryId: string, conversationId: string, storageSource: 'local' | 'server' = 'local'): ResourceCard[] {
  const cards = new Map<string, ResourceCard>();
  for (const [index, item] of items.entries()) {
    if (item.metadata?.kind === 'entry-card') {
      const ref = record(item.content);
      if (typeof ref?.cardId === 'string' && typeof ref.title === 'string' && typeof ref.entryId === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(ref.entryId)) {
        if (ref.requestId!==undefined && (!ref.conversationId || !runId(ref.requestId))) continue;
        const dependency=record(ref.dependency);
        if (ref.dependency!==undefined && (!dependency || !runId(dependency.bindingId) || !alias(dependency.alias) || !string(dependency.sourceRunId))) continue;
        if (ref.runId !== undefined && !runId(ref.runId)) continue;
        if (ref.conversationId !== undefined && (ref.runId || !runId(ref.conversationId))) continue;
        cards.set(ref.cardId,{id:ref.cardId,kind:ref.runId ? 'run' : ref.conversationId ? 'bot' : 'kanban',title:ref.title.slice(0,200),itemId:item.id,entryLink:true,
          target:{source:storageSource,projectId,entryId:ref.entryId,...(ref.runId && {runId:ref.runId}),...(ref.conversationId && {conversationId:ref.conversationId}),...(runId(ref.requestId) && {requestId:ref.requestId})},preview:ref.preview !== false,
          ...(record(ref.params) && {params:record(ref.params)}),...(record(ref.dependency) && {dependency:ref.dependency as ResourceCard["dependency"]})});
      }
      continue;
    }
    if (!['agent-part', 'opencode-part'].includes(String(item.metadata?.kind)) || item.metadata?.partType !== 'tool') { continue; }
    const content = record(item.content);
    if (content?.status !== 'success') { continue; }
    const tool = string(content.tool) ?? '';
    // A read reports file contents, not a request to present a resource.
    if (tool === 'read') { continue; }
    let output = record(content.output);
    const details = record(output?.details);
    if (Array.isArray(output?.content) && output.content.length === 1) {
      try { output = record(JSON.parse(String(record(output.content[0])?.text))); } catch { /* The raw tool output remains available in details. */ }
    }
    let descriptor = record(details?.resourceCard) ?? record(record(output?.details)?.resourceCard);
    const input = record(content.input) ?? {};
    if (tool === 'workflow-ui_present_card') {
      const presentation = output?.action ? output : input;
      if (presentation.action === 'remove') { cards.delete(String(presentation.cardId)); continue; }
      if (presentation.action !== 'upsert') { continue; }
      descriptor = presentation;
    }
    if (!descriptor) {
      const target: Record<string, unknown> = { source: 'local', projectId, entryId };
      let kind: ResourceCard['kind'] | undefined;
      if (tool === 'workflow-desktop_open_dock_tool' && input.tool === 'files') {
        kind = 'file'; target.filePath = input.filePath ?? input.path;
      } else if (tool === 'workflow-desktop_open_project' && input.kind === 'project') {
        kind = 'project'; target.projectId = input.targetId;
      } else if (tool === 'workflow-desktop_open_dock_tool') {
        if (input.tool === 'browser') { kind = 'browser'; target.url = input.url; }
        if (input.tool === 'preview') { kind = 'kanban'; }
        if (input.tool === 'open-project' && input.openedProjectKind === 'project') { kind = 'project'; target.projectId = input.openedProjectId; }
      }
      if (!kind) { continue; }
      descriptor = { kind, target, title: record(output?.document)?.title };
    }
    const kind = descriptor.kind as ResourceCard['kind'];
    if (!['project', 'browser', 'file', 'kanban'].includes(kind)) { continue; }
    const target = Object.fromEntries(Object.entries(record(descriptor.target) ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length < 8192));
    if (target.source === 'current') {
      target.source = 'local';
      target.projectId ??= projectId; target.entryId ??= entryId;
    }
    if (target.source && !['local', 'server'].includes(target.source)) { continue; }
    if (kind === 'browser') {
      try { const url = new URL(target.url); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) { continue; } } catch { continue; }
    } else {
      target.source ??= 'local'; target.projectId ??= projectId;
      if (target.projectId === projectId) target.entryId ??= entryId;
      if (!target.entryId) continue;
      if (target.scope === 'conversation') { target.conversationId ??= conversationId; }
      if (kind === 'file' && (!target.filePath || /^(?:[\\/]|[a-z]:)|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(target.filePath))) { continue; }
    }
    const id = string(descriptor.cardId) ?? `${kind}:${JSON.stringify(target)}`;
    if (!target.query) delete target.query;
    const explicitTitle = string(descriptor.title);
    const humanTitle = explicitTitle !== target.projectId && explicitTitle !== target.documentId ? explicitTitle : undefined;
    const fallback = kind === 'file' ? target.filePath?.split(/[\\/]/).at(-1) ?? t('File')
      : kind === 'browser' ? target.url ?? t('Browser') : kind === 'kanban' ? t('Kanban') : t('Project');
    const title = (humanTitle ?? fallback).slice(0, 200);
    const kanban = record(descriptor.kanban), values = record(kanban?.values);
    cards.set(id, { id, kind, title, target, itemId: item.id ?? String(index),
      ...(typeof descriptor.preview === 'boolean' ? { preview: descriptor.preview } : {}),
      ...(typeof descriptor.pinned === 'boolean' ? { pinned: descriptor.pinned } : {}),
      ...(kind === 'kanban' && ['preview', 'save'].includes(String(kanban?.mode)) && values && Object.keys(values).length <= 100
        && isConfigurationValue(values) ? { kanban: { mode: kanban!.mode as 'preview' | 'save', values: values as ConfigurationValues } } : {}),
    });
  }
  return [...cards.values()];
}
