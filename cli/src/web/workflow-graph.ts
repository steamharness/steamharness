import dagre from '@dagrejs/dagre';
import { t } from './localization';
import { describeRunArguments } from './workflow-arguments';
import { projectParameters, type ExecutionItem, type Project } from './workflow-types';
import type { RunRecord } from './workflow-workspace';

export interface GraphNode {
  id: string;
  kind: 'input' | 'entry' | 'node' | 'branch' | 'loop' | 'path' | 'join' | 'result';
  label: string;
  caption?: string;
  detail: Record<string, unknown>;
  status?: string;
  executionId?: string;
  order?: number;
  durationMs?: number;
  x: number; y: number; width: number; height: number;
}
export interface GraphEdge {
  from: string; to: string; label?: string; overlapping?: boolean;
  points: { x: number; y: number }[];
  labelPosition?: { x: number; y: number };
}
export interface WorkflowGraph {
  nodes: GraphNode[]; edges: GraphEdge[]; diagnostics: string[]; width: number; height: number;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}
function callTitle(item: Extract<ExecutionItem, { kind: 'node' }>): string | undefined {
  for (const argument of Array.isArray(item.arguments) ? item.arguments : []) {
    const value = record(record(record(argument).value).value);
    const name = record(value.name);
    if (name.kind === 'literal' && typeof name.value === 'string') return name.value;
  }
}
function node(id: string, kind: GraphNode['kind'], label: string, detail: GraphNode['detail'], caption?: string): GraphNode {
  const compact = kind === 'path' || kind === 'join';
  return { id, kind, label, caption, detail, x: 0, y: 0, width: compact ? 166 : 222, height: compact ? 42 : 70 };
}

function runtimeKind(name: string): GraphNode['kind'] {
  if (name === 'run-if' || name === 'question-classifier') return 'branch';
  if (name === 'run-for' || name === 'run-while') return 'loop';
  return 'node';
}

function runtimeCaption(row: GraphNode['detail'], name: string): string {
  const info = record(row.executionInfo);
  const branch = text(info.selectedBranch) ?? text(info.branch) ?? (name === 'question-classifier' ? text(row.output) : undefined);
  if (branch) return t('Selected path · {0}', branch);
  const count = info.iterations ?? info.iterationCount;
  if (typeof count === 'number') return t('Completed iterations · {0}', count);
  if (row.status === 'failed' && text(record(row.error).message)) return String(record(row.error).message);
  return text(record(row.metadata).type) ?? text(row.kind) ?? name;
}

function time(value: unknown): number {
  return typeof value === 'number' ? value : Date.parse(String(value));
}

// The report records start order, not dependencies. In particular, an enclosing
// runIf/runFor can finish after its children. Never group calls by display name.
export function executionSteps(project: Project, run: RunRecord): GraphNode[] {
  const records = [...run.nodes];
  if (records.every(row => typeof row.order === 'number')) records.sort((a, b) => Number(a.order) - Number(b.order));
  const pending = run.pendingInput;
  const status = pending && run.status === 'running' ? 'waiting_for_input' : run.status;
  const operation = run.entrypointId ?? text(run.report?.entrypointId);
  const entry = project.entrypoints.find(item => item.id === operation);
  const title = text(run.report?.entrypointTitle) ?? entry?.title ?? operation ?? run.title;
  const { args, preview } = describeRunArguments(run.args, projectParameters(project, operation).fields);
  const start = node('input', 'input', records.length ? title : t('Run parameters'), {
    startedAt: run.createdAt, input: args, entrypointId: operation,
    sourceEntryId: run.entryRequest?.sourceEntryId, schedule: run.schedule?.scheduleName, rerunOf: run.rerunOf,
  }, preview || t('No arguments passed'));
  const labels = records.map(row => text(record(row.metadata).title) ?? text(row.name) ?? text(row.nodeName) ?? t('Node'));
  const counts = new Map<string, number>(), seen = new Map<string, number>();
  for (const name of labels) counts.set(name, (counts.get(name) ?? 0) + 1);
  let waiting = -1;
  if (pending && status === 'waiting_for_input') {
    records.forEach((row, i) => {
      if (row.name === pending.nodeName || row.nodeName === pending.nodeName || labels[i] === pending.nodeName
        || labels[i] === pending.title && row.name === 'user-input') waiting = i;
    });
  }
  const steps = records.map((row, index) => {
    const label = labels[index], instance = (seen.get(label) ?? 0) + 1;
    seen.set(label, instance);
    const name = text(row.name) ?? text(row.nodeName) ?? '';
    const executionId = text(row.executionId);
    let state = text(row.status);
    if (state === 'running' && status !== 'running') state = status;
    if (waiting === index && state !== 'success') state = 'waiting_for_input';
    const step = node(executionId ? `execution:${executionId}` : `step:${index}`, runtimeKind(name),
      counts.get(label)! > 1 ? `${label} #${instance}` : label, { ...row, status: state }, runtimeCaption(row, name));
    step.order = index + 1;
    step.executionId = executionId;
    step.status = state;
    step.durationMs = typeof row.durationMs === 'number' ? row.durationMs : undefined;
    return step;
  });
  // Waiting for input is a pause on the requesting node, not a second execution or an error.
  if (pending && steps[waiting]?.status === 'waiting_for_input') {
    const request = steps[waiting];
    request.caption = pending.description || pending.nodeName;
    request.detail.pendingInput = pending.title;
    if (record(request.detail.error).type === 'user_input_required') delete request.detail.error;
    return [start, ...steps];
  }
  // Direct entrypoints, and validation errors before the first hook, have no node reports.
  if (!steps.length) steps.push(node('entry', 'entry', title, { entrypointId: operation, runId: run.id }, operation ?? project.name));
  const total = run.outputSummary?.total ?? run.items.length;
  const error = run.error ?? (pending ? undefined : run.report?.error?.message);
  const resultTitle = record(run.report?.error).type === 'input_validation' ? t('Invalid run parameters') : t('Result');
  const end = node('result', 'result', pending?.title || resultTitle, {
    runId: run.id, startedAt: run.createdAt, endedAt: run.report?.endedAt, error, outputCount: total,
    pendingInput: pending?.title, tokenUsage: run.tokenUsage?.display ? run.tokenUsage.run : undefined,
  }, error || (pending ? pending.nodeName : t('Outputs · {0}', total)));
  end.status = status;
  end.durationMs = run.durationMs;
  return [start, ...steps, end];
}

// Continue down the outside edge when a row fills. This keeps neighboring
// executions connected at readable size without running a DAG solver per event.
export function layoutExecutionGraph(nodes: GraphNode[], available: number): WorkflowGraph {
  const gap = 38, margin = 24, height = 100;
  const columns = available >= 786 && nodes.length !== 4 ? 3 : available >= 546 ? 2 : 1;
  const width = Math.max(210, Math.min(274, Math.floor((available - 2 * margin - (columns - 1) * gap) / columns)));
  const rows = Math.ceil(nodes.length / columns);
  const edges: GraphEdge[] = [];
  for (const [i, current] of nodes.entries()) {
    const row = Math.floor(i / columns), col = row % 2 ? columns - 1 - i % columns : i % columns;
    current.width = width; current.height = height;
    current.x = margin + width / 2 + col * (width + gap);
    current.y = margin + height / 2 + row * (height + gap);
    if (!i) continue;
    const prev = nodes[i - 1], dx = Math.sign(current.x - prev.x), dy = Math.sign(current.y - prev.y);
    const overlapping = !!(prev.order && current.order && (time(prev.detail.endedAt) > time(current.detail.startedAt)
      || prev.status === 'running' && !prev.detail.endedAt));
    edges.push({ from: prev.id, to: current.id, overlapping, points: [
      { x: prev.x + dx * width / 2, y: prev.y + dy * height / 2 },
      { x: current.x - dx * (width / 2 + 3), y: current.y - dy * (height / 2 + 3) },
    ] });
  }
  return { nodes, edges, diagnostics: [], width: columns * (width + gap) - gap + 2 * margin,
    height: rows * (height + gap) - gap + 2 * margin };
}

export function projectExecution(project: Project, entrypointId?: string) {
  const entry = project.entrypoints.find(item => item.id === entrypointId);
  return entry?.execution ?? (!project.entrypoints.length || !entrypointId || entrypointId === project.defaultEntrypoint ? project.execution : undefined);
}

// A current definition may differ from the version that produced a saved run.
// Keep the topology independent of the recorded instances and their statuses.
export function layoutProjectGraph(project: Project, entrypointId?: string): WorkflowGraph {
  const nodes: GraphNode[] = [], edges: GraphEdge[] = [], diagnostics: string[] = [];
  const execution = projectExecution(project, entrypointId);
  const add = (item: GraphNode) => { nodes.push(item); return item.id; };
  const edge = (from: string, to: string, label?: string) => edges.push({ from, to, label, points: [] });
  const sequence = (items: ExecutionItem[], inputs: string[], prefix: string): string[] => {
    let previous = inputs;
    const connect = (id: string) => { for (const from of previous) edge(from, id); previous = [id]; };
    for (const [index, item] of items.entries()) {
      const key = `${prefix}-${index}`;
      if (item.kind === 'node') {
        const definition = project.definitions?.nodes?.[item.nodeId];
        const name = text(definition?.configuredName) ?? definition?.name ?? callTitle(item) ?? item.nodeId;
        connect(add(node(key, 'node', name, { definition, call: item }, item.standardName ?? item.nodeId)));
      } else if (item.kind === 'branch') {
        const title = item.label ?? item.condition ?? (item.decision && callTitle(item.decision)) ?? t('Branch');
        const start = add(node(key, 'branch', title, item, t('Branch')));
        connect(start);
        const end = node(`${key}-end`, 'join', t('Merge'), { branchId: item.branchId });
        for (const [branchIndex, branch] of item.branches.entries()) {
          const name = branch.label ?? (branch.kind === 'if' ? t('Condition met') : branch.kind === 'else' ? t('Otherwise') : branch.condition ?? branch.kind);
          const label = add(node(`${key}-path-${branchIndex}`, 'path', name, branch));
          edge(start, label);
          for (const tail of sequence(branch.children, [label], label)) edge(tail, end.id);
        }
        if (!item.branches.some(branch => branch.kind === 'else') && !item.branches.some(branch => branch.kind === 'case')) {
          edge(start, end.id, t('Otherwise'));
        }
        previous = [add(end)];
      } else if (item.kind === 'loop') {
        const start = add(node(key, 'loop', item.label ?? item.condition ?? t('Loop'), item, t('Loop')));
        connect(start);
        for (const tail of sequence(item.children, [start], `${key}-body`)) edge(tail, start, t('Loop'));
        const end = add(node(`${key}-end`, 'join', t('Loop end'), { loopId: item.loopId }));
        edge(start, end, t('Complete')); previous = [end];
      }
    }
    return previous;
  };
  if (execution?.children?.length) sequence(execution.children, [], 'structure');
  diagnostics.push(...(project.diagnostics?.warnings ?? []).map(item => item.message), ...(project.diagnostics?.violations ?? []).map(item => item.message));
  const graph = new dagre.graphlib.Graph({ multigraph: true }).setGraph({ rankdir: 'TB', nodesep: 32, ranksep: 40, marginx: 24, marginy: 24 }).setDefaultEdgeLabel(() => ({}));
  for (const item of nodes) graph.setNode(item.id, { width: item.width, height: item.height });
  for (const [index, item] of edges.entries()) graph.setEdge(item.from, item.to, { width: item.label ? 78 : 0, height: item.label ? 20 : 0 }, String(index));
  if (nodes.length) dagre.layout(graph);
  for (const item of nodes) Object.assign(item, graph.node(item.id));
  for (const [index, item] of edges.entries()) {
    const layout = graph.edge({ v: item.from, w: item.to, name: String(index) });
    item.points = layout.points;
    if (item.label && 'x' in layout && 'y' in layout) item.labelPosition = { x: Number(layout.x), y: Number(layout.y) };
  }
  return { nodes, edges, diagnostics: [...new Set(diagnostics)], width: graph.graph().width || 400, height: graph.graph().height || 160 };
}
