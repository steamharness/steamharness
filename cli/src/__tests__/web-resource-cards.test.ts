import { describe, expect, it } from 'vitest';
import { conversationResourceCards, inspectedCardDirectory } from '../web/resource-cards';
import type { OutputItem } from '../web/workflow-types';

describe('custom tool resource cards', () => {
  it('keeps native board links on the saved entry and never persists caller URLs or preview identifiers', async () => {
    const {entryCardItem} = await import('../web/resource-cards');
    const project = {id:'project',entries:[{entryId:'board',type:'kanban'},{entryId:'other',type:'bot'}]} as import('../web/workflow-types').Project;
    const target = {entryId:'board',source:'current',projectId:'project'};
    const value = {action:'upsert',kind:'kanban',title:'Tasks',cardId:'sprint',target};
    const item = entryCardItem(project,{...value,target:{...target,url:'https://example.invalid',viewId:'temp'}})!;
    expect(item.content).toEqual({cardId:'sprint',entryId:'board',title:'Tasks',preview:true});
    expect(conversationResourceCards([item],project.id,'chat','turn')).toMatchObject([{entryLink:true,target:{source:'local',entryId:'board',projectId:'project'}}]);
    expect(entryCardItem(project,{...value,dependency:{alias:'inventory'}},'source')).toBeUndefined();
    expect(entryCardItem(project,{...value,kind:'bot',conversationId:crypto.randomUUID(),requestId:'not-an-id',
      target:{...target,entryId:'other'}})).toBeUndefined();
    for (const change of [{source:'server'},{projectId:'elsewhere'},{entryId:'other'},{entryId:'missing'}]) {
      expect(entryCardItem(project,{...value,target:{...target,...change}})).toBeUndefined();
    }
  });
  const projectId = 'agent', conversationId = 'conversation';
  const item = (tool: string, output: unknown, status = 'success'): OutputItem => ({
    id: 'tool-call', contentType: 'application/json', title: tool,
    metadata: { kind: 'agent-part', partType: 'tool' },
    content: { type: 'tool', tool, status, input: {}, output },
  });

  it('only creates a file card for an explicit open, not a tool reading the same path', () => {
    const filePath = 'src/example.js';
    const metadata = { kind: 'agent-part', partType: 'tool' };
    const read = { id: 'read', metadata, content: { tool: 'read', status: 'success', input: { filePath } } };
    const open = { id: 'open', metadata,
      content: { tool: 'workflow-desktop_open_dock_tool', status: 'success', input: { tool: 'files', filePath } } };
    expect(conversationResourceCards([read], projectId, 'main', conversationId)).toEqual([]);
    const text = JSON.stringify({ details: { resourceCard: { kind: 'file', target: { filePath } } } });
    expect(conversationResourceCards([item('read', { content: [{ type: 'text', text }] })], projectId, 'main', conversationId)).toEqual([]);
    expect(conversationResourceCards([open, read], projectId, 'main', conversationId)).toMatchObject([
      { itemId: 'open', kind: 'file', target: { filePath } },
    ]);
  });

  it('extracts a map card from custom tool details with its stable card id', () => {
    const presentation = { action: 'upsert', cardId: 'map-2d', kind: 'project', title: 'Map',
      target: { source: 'local', projectId, entryId: 'map-2d' }, preview: true, pinned: true };
    const output = { content: [{ type: 'text', text: JSON.stringify(presentation) }], details: { resourceCard: presentation } };
    expect(conversationResourceCards([item('map_open_kanban', output)], projectId, 'main', conversationId)).toEqual([
      { id: 'map-2d', kind: 'project', title: 'Map', target: presentation.target, itemId: 'tool-call', preview: true, pinned: true },
    ]);
    expect(conversationResourceCards([item('map_open_kanban', output, 'failed')], projectId, 'main', conversationId)).toEqual([]);
  });

  it('only associates an explicit card with a preceding successful inspection of the same project and entry', () => {
    const target = { source: 'local', projectId: 'board', entryId: 'map' };
    const present = item('workflow-ui_present_card', { action: 'upsert', cardId: 'map', kind: 'kanban', target });
    const inspect = (id = 'board', status = 'success') => ({ ...item('workflow-studio_get_entries', { content: [{ type: 'text', text: JSON.stringify({
      projectId, entryId: 'studio-control', entrypointId: 'get_entries', status, output: { errCode: 0, operation: 'studio.entries.get',
        value: { projectId: id, entries: [{ entryId: 'map' }], projectDir: '/board' } },
    }) }] }), id: 'inspection' });
    const directory = (items: OutputItem[]) => inspectedCardDirectory(items, conversationResourceCards(items, projectId, 'main', conversationId)[0]!, projectId);
    expect(directory([inspect(), present])).toBe('/board');
    expect(directory([present, inspect()])).toBeUndefined();
    expect(directory([inspect('different'), present])).toBeUndefined();
    expect(directory([inspect('board', 'failed'), present])).toBeUndefined();
  });

  it('updates a Kanban card without losing its configuration and removes it by id', () => {
    const target = { source: 'current', configurationId: 'named' };
    const first = item('workflow-ui_present_card', { action: 'upsert', cardId: 'map', kind: 'kanban', target, preview: true,
      kanban: { mode: 'preview', values: { title: 'Initial' } } });
    const updated = item('workflow-ui_present_card', { action: 'upsert', cardId: 'map', kind: 'kanban', target, preview: false,
      kanban: { mode: 'preview', values: { title: 'Updated' } } });
    expect(conversationResourceCards([first, updated], projectId, 'main', conversationId)).toMatchObject([
      { id: 'map', preview: false, target: { source: 'local', projectId, entryId: 'main', configurationId: 'named' },
        kanban: { mode: 'preview', values: { title: 'Updated' } } },
    ]);
    expect(conversationResourceCards([first, item('workflow-ui_present_card', { action: 'remove', cardId: 'map' })], projectId, 'main', conversationId)).toEqual([]);
  });

  it.each([
    ['kanban', { configurationId: 'named-map' }], ['project', { configurationId: 'named-map' }],
    ['file', { filePath: 'README.md' }],
  ] as const)('preserves an explicit current %s target', (kind, fields) => {
    const target = { source: 'current', projectId: 'workspace', entryId: 'map-2d', ...fields };
    const presentation = { action: 'upsert', cardId: 'map', kind, target };
    const output = { content: [{ type: 'text', text: JSON.stringify(presentation) }], details: {} };
    expect(conversationResourceCards([item('workflow-ui_present_card', output)], projectId, 'main', conversationId)[0].target)
      .toEqual({ ...target, source: 'local' });
  });

  it('keeps a sibling entry and rejects unsafe file paths', () => {
    const sibling = item('workflow-ui_present_card', { action: 'upsert', cardId: 'map', kind: 'kanban',
      target: { source: 'current', entryId: 'map-2d' } });
    expect(conversationResourceCards([sibling], projectId, 'agent', conversationId)[0].target)
      .toEqual({ source: 'local', projectId, entryId: 'map-2d' });
    const unsafe = item('workflow-ui_present_card', { action: 'upsert', kind: 'file',
      target: { source: 'local', filePath: '../secret.txt' } });
    expect(conversationResourceCards([unsafe], projectId, 'main', conversationId)).toEqual([]);
  });
});
