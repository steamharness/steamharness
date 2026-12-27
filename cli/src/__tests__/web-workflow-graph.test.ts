// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { executionSteps, layoutExecutionGraph, layoutProjectGraph, projectExecution } from '../web/workflow-graph';
import { WorkflowGraphView, workflowGraphDialogs, workflowGraphHtml } from '../web/ui/workflow-graph-view';
import type { Project } from '../web/workflow-types';
import type { RunRecord } from '../web/workflow-workspace';
import { t } from '../web/localization';

const project: Project = {
  aggregateName: 'Review', defaultEntry: 'main', entryRoot: '/review', uri: 'file:///review', folderPath: '/review',
  id: 'graph', name: 'Review', entryId: 'main', entries: [], projectType: 'workflow', fields: [], defaultEntrypoint: 'review',
  entrypoints: [{ id: 'review', title: 'Review', fields: [], execution: { kind: 'sequence', children: [
    { kind: 'branch', branchId: 'decision', condition: 'Classify', branches: [
      { kind: 'if', label: 'Quick', children: [{ kind: 'node', nodeId: 'skip', callId: 'skip' }] },
      { kind: 'else', label: 'Full', children: [{ kind: 'node', nodeId: 'check', callId: 'check' }] },
    ] },
    { kind: 'loop', loopId: 'loop', children: [{ kind: 'node', nodeId: 'check', callId: 'repeat' }] },
  ] } }],
};
const node = (name: string, order: number, extra = {}) => ({
  name, executionId: 'id-' + order, order, status: 'success', durationMs: 10, startedAt: order * 10, endedAt: order * 10 + 10, ...extra,
});
const run: RunRecord = {
  id: 'run', title: 'Renamed', scopeId: 'run', createdAt: 1, updatedAt: 99, entrypointId: 'review', args: ['--input', '{}'],
  params: { input: 'stale' }, policies: {}, files: [], items: [], events: [], logs: '', resolvedInputs: [], status: 'failed', error: 'Invalid data',
  nodes: [
    node('run-if', 1, { metadata: { title: 'Classify' }, executionInfo: { selectedBranch: 'Full' }, endedAt: 32 }),
    node('read', 2), node('run-for', 3, { executionInfo: { iterations: 2 }, endedAt: 82 }),
    node('check', 4), node('transform', 5), node('check', 6), node('transform', 7),
    node('unexpected', 8, { status: 'failed', input: { password: 'private', name: '<img src=x>' }, error: { message: 'Invalid data' } }),
  ],
};
const el = (id: string) => document.getElementById(id)!;
function graphView() {
  const view = new WorkflowGraphView();
  view.update(project, run);
  return view;
}

beforeEach(() => {
  document.body.innerHTML = `<div id="flow-view">${workflowGraphHtml()}</div>${workflowGraphDialogs()}`;
  for (const dialog of document.querySelectorAll('dialog')) {
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; dialog.dispatchEvent(new Event('close')); };
  }
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  document.body.replaceChildren();
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
});

it.each([320, 700, 950])('keeps the actual execution order and connected steps at %i pixels', width => {
  const path = layoutExecutionGraph(executionSteps(project, { ...run, nodes: [...run.nodes].reverse() }), width);
  expect(path.nodes.map(item => item.label)).toEqual(['Review', 'Classify', 'read', 'run-for', 'check #1', 'transform #1', 'check #2', 'transform #2', 'unexpected', t('Result')]);
  expect(path.nodes[1].caption).toContain('Full');
  expect(path.nodes[3].caption).toContain('2');
  expect(path.nodes[1].kind).toBe('branch');
  expect(path.nodes[3].kind).toBe('loop');
  expect(path.edges.filter(edge => edge.overlapping).map(edge => edge.from)).toEqual(['execution:id-1', 'execution:id-3']);
  expect(path.edges).toHaveLength(path.nodes.length - 1);
  for (const [index, edge] of path.edges.entries()) {
    expect([edge.from, edge.to]).toEqual([path.nodes[index].id, path.nodes[index + 1].id]);
    const [a, b] = edge.points;
    expect(Math.hypot(a.x - b.x, a.y - b.y)).toBe(35);
  }
  expect(path.width).toBeLessThanOrEqual(width);
  expect(new Set(path.nodes.map(step => [step.x, step.y].join('/'))).size).toBe(path.nodes.length);
});

it('keeps unobserved paths and back edges in the current definition only', () => {
  const definition = layoutProjectGraph(project, 'review');
  expect(definition.nodes.filter(item => item.kind === 'path').map(item => item.label)).toEqual(['Quick', 'Full']);
  expect(definition.nodes.every(item => !item.status && !item.executionId)).toBe(true);
  expect(definition.edges.some(item => item.label === t('Loop') && Number.isFinite(item.labelPosition?.x))).toBe(true);
  expect(projectExecution({ ...project, execution: project.entrypoints[0].execution }, 'removed')).toBeUndefined();
  const view = graphView();
  const names = () => el('graph-surface').textContent;
  expect(names()).not.toContain('Quick');
  el('graph-definition').click();
  expect(names()).toContain('Quick');
  el('graph-run').click();
  expect(names()).not.toContain('Quick');
  view.clear();
});

it('shows failed direct entrypoints without suggesting that defined nodes ran', () => {
  const steps = executionSteps(project, { ...run, nodes: [], args: ['--token', 'sensitive-value'], durationMs: 26 });
  expect(steps.map(step => step.kind)).toEqual(['input', 'entry', 'result']);
  expect(steps[2]).toMatchObject({ status: 'failed', caption: 'Invalid data', durationMs: 26 });
  expect(JSON.stringify(steps)).not.toMatch(/sensitive-value|stale|Quick/);
});

it('locates the failed execution, inspects safely and preserves nodes, zoom and selection through log updates', () => {
  const view = graphView();
  const surface = el('graph-surface');
  const failure = document.querySelector<HTMLButtonElement>('[data-execution-id="id-8"]')!;
  el('graph-locate').click();
  expect(document.activeElement).toBe(failure);
  failure.click();
  expect(el('node-detail').textContent).toContain('Invalid data');
  expect(el('node-detail').textContent).toContain('[redacted]');
  expect(el('node-detail').textContent).not.toContain('private');
  expect(el('node-detail').querySelector('img')).toBeNull();
  el('zoom-in').click();
  view.update(project, { ...run, logs: 'extra log' });
  expect(surface.contains(failure)).toBe(true);
  expect(el('graph-scale').textContent).toBe('110%');
  el('previous-node').click();
  expect(el('node-title').textContent).toBe('transform #2');
  el('next-node').click();
  expect(el('node-title').textContent).toBe('unexpected');
  el('close-node').click();
  el('expand-graph').click();
  expect(el('graph-dialog').contains(surface)).toBe(true);
  view.update(project, { ...run, id: 'next', nodes: [], status: 'success', error: undefined });
  expect(el('flow-view').contains(surface)).toBe(true);
  expect(el('graph-scale').textContent).toBe('100%');
  expect(el('graph-locate').hidden).toBe(true);
  expect(surface.textContent).not.toContain('Invalid data');
});

it('distinguishes pending input from a failed node, then updates its details when the run resumes', () => {
  const view = new WorkflowGraphView();
  const pending = { ...run, status: 'waiting_for_input' as const, error: undefined, nodes: [node('review', 1, { status: 'failed' })],
    pendingInput: { requestId: 'approval', nodeName: 'review', title: 'Approve report', params: [] } };
  view.update(project, pending);
  const step = document.querySelector<HTMLButtonElement>('[data-execution-id="id-1"]')!;
  expect(step.dataset.status).toBe('waiting_for_input');
  step.click();
  view.update(project, { ...pending, status: 'success', pendingInput: undefined, nodes: [node('review', 1, { output: { approved: true } })] });
  expect(step.dataset.status).toBe('success');
  expect(el('node-detail').textContent).toContain('approved');
  expect(el('graph-locate').hidden).toBe(true);
});
