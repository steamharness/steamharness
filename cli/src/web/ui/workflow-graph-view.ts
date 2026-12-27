import { locale, t } from '../localization';
import { maskDiagnostic } from '../diagnostic-mask';
import { executionSteps, layoutExecutionGraph, layoutProjectGraph, projectExecution, type GraphNode, type WorkflowGraph } from '../workflow-graph';
import type { Project } from '../workflow-types';
import type { RunRecord } from '../workflow-workspace';
import { runStatusLabels } from './history-status';
import { formatRunDuration } from './process-log';
import { escapeHtml, iconHtml, updateIcon } from './ui';
import './workflow-graph.css';

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const action = (id: string, label: string, icon: string) =>
  `<button id="${id}" class="icon-button" type="button" title="${label}" aria-label="${label}">${iconHtml(icon)}</button>`;

export function workflowGraphHtml(): string {
  return `<section id="graph-panel" aria-label="${t('Graph')}">
    <div class="graph-toolbar">
      <div class="graph-modes" role="group" aria-label="${t('Graph view')}">
        <button id="graph-run" aria-pressed="true">${t('This run')}</button>
        <button id="graph-definition" aria-pressed="false">${t('Current definition')}</button>
      </div>
      <span id="graph-count"></span>
      <div class="graph-controls">
        <button id="graph-locate" hidden>${iconHtml('target')}<span></span></button>
        ${action('zoom-out', t('Zoom out'), 'zoom-out')}
        <button type="button" id="graph-scale" title="${t('Reset zoom')}" aria-label="${t('Reset zoom')}">100%</button>
        ${action('zoom-in', t('Zoom in'), 'zoom-in')}
        ${action('fit-graph', t('Fit graph'), 'layout-centered')}
        ${action('expand-graph', t('Expand graph'), 'screen-full')}
      </div>
    </div>
    <div id="graph-viewport" tabindex="0" role="region" aria-label="${t('Graph')}" aria-describedby="graph-note">
      <div id="graph-size"><div id="graph-surface"></div></div>
    </div>
    <footer id="graph-note"></footer>
    <div id="graph-diagnostics" hidden></div>
  </section>`;
}

export function workflowGraphDialogs(): string {
  return `<dialog id="graph-dialog" aria-label="${t('Graph')}"></dialog>
    <dialog id="node-dialog" class="conversation-dialog" aria-labelledby="node-title">
      <header><h2 id="node-title"></h2>
        ${action('previous-node', t('Previous step'), 'chevron-left')}
        ${action('next-node', t('Next step'), 'chevron-right')}
        ${action('close-node', t('Close'), 'close')}
      </header>
      <div id="node-detail" class="dialog-body"></div>
    </dialog>`;
}

const icons: Record<GraphNode['kind'], string> = {
  input: 'symbol-parameter', entry: 'debug-start', result: 'output', node: 'symbol-method',
  branch: 'git-branch', loop: 'sync', path: 'arrow-right', join: 'git-merge',
};
const glyphs: Record<string, string> = {
  success: 'pass', failed: 'error', timed_out: 'watch', running: 'loading', waiting_for_input: 'question',
  aborted: 'debug-stop', interrupted: 'debug-pause',
};
function duration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return '';
  return ms < 1000 ? `${Math.max(0, Math.round(ms))} ms` : formatRunDuration(ms);
}
function date(value: unknown): string {
  const time = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(time) ? new Date(time).toLocaleString(locale()) : '';
}
function statusLabel(node: GraphNode): string {
  if (node.status) return runStatusLabels[node.status] ?? node.status;
  return node.kind === 'input' ? t('Start') : node.kind === 'entry' ? t('Workflow entrypoint') : '';
}

function showDetails(node: GraphNode, isDefinition: boolean, index: number, count: number): void {
  const dialog = get<HTMLDialogElement>('node-dialog'), root = get('node-detail');
  get('node-title').textContent = node.label;
  get<HTMLButtonElement>('previous-node').disabled = index <= 0;
  get<HTMLButtonElement>('next-node').disabled = index + 1 >= count;
  const info = document.createElement('dl');
  const field = (name: string, value: unknown) => {
    if (value === undefined || value === null || value === '') return;
    const key = document.createElement('dt'), content = document.createElement('dd');
    key.textContent = name; content.textContent = maskDiagnostic(String(value));
    info.append(key, content);
  };
  const data = node.detail;
  field(t('Status'), statusLabel(node));
  field(t('Duration'), duration(node.durationMs));
  field(t('Start time'), date(data.startedAt));
  field(t('End time'), date(data.endedAt));
  field(t('Workflow entrypoint'), data.entrypointId);
  field(t('Schedule'), data.schedule);
  field(t('Calling entry'), data.sourceEntryId);
  field(t('Rerun of'), data.rerunOf);
  field(t('Run ID'), data.runId);
  field(t('Execution ID'), node.executionId);
  field(t('Output count'), data.outputCount);
  field(t('Waiting for input'), data.pendingInput);
  const sections: HTMLElement[] = [];
  const section = (label: string, value: unknown, open = true) => {
    if (value == null || value === '') return;
    const details = document.createElement('details'), summary = document.createElement('summary'), pre = document.createElement('pre');
    details.open = open; summary.textContent = label;
    pre.textContent = maskDiagnostic(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
    details.append(summary, pre); sections.push(details);
  };
  if (isDefinition) {
    field(t('Name'), node.label);
    field(t('Type'), node.kind === 'path' ? data.kind : node.caption);
    field(t('Condition'), data.condition);
    field(t('Description'), data.description);
    section(t('Definition'), data, false);
  }
  else {
    section(t('Error details'), data.error);
    section(t('Execution details'), data.executionInfo);
    section(t('Input'), data.input);
    section(t('Output'), data.output);
    section(t('Token usage'), data.tokenUsage);
    section(t('Metadata'), data.metadata, false);
  }
  const expanded = new Map(Array.from(root.querySelectorAll('details'), item => [item.querySelector('summary')!.textContent, item.open]));
  const same = root.dataset.id === node.id;
  if (same) for (const item of sections) {
    const key = item.querySelector('summary')!.textContent;
    if (expanded.has(key)) (item as HTMLDetailsElement).open = expanded.get(key)!;
  }
  const top = same ? root.scrollTop : 0;
  root.dataset.id = node.id; root.replaceChildren(...(info.children.length ? [info] : []), ...sections);
  if (!dialog.open) dialog.showModal();
  root.scrollTop = top;
}

function connectors(graph: WorkflowGraph): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', String(graph.width)); svg.setAttribute('height', String(graph.height)); svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = '<defs><marker id="workflow-arrow" markerWidth="6" markerHeight="8" refX="5" refY="4" orient="auto"><path d="M0 0 L6 4 L0 8 Z"/></marker></defs>';
  for (const edge of graph.edges) {
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('class', edge.overlapping ? 'graph-edge overlap' : 'graph-edge');
    path.setAttribute('d', edge.points.map(({ x, y }, i) => `${i ? 'L' : 'M'}${x},${y}`).join(' '));
    path.setAttribute('marker-end', 'url(#workflow-arrow)'); svg.append(path);
    if (edge.label && edge.labelPosition) {
      const label = document.createElementNS(svg.namespaceURI, 'text');
      label.setAttribute('x', String(edge.labelPosition.x)); label.setAttribute('y', String(edge.labelPosition.y));
      label.textContent = edge.label; svg.append(label);
    }
  }
  return svg;
}

function renderStep(button: HTMLButtonElement, step: GraphNode): void {
  const status = statusLabel(step), elapsed = duration(step.durationMs);
  const caption = maskDiagnostic(step.caption ?? '');
  const label = [step.label, caption, status, elapsed].filter(Boolean).join(' · ');
  button.className = `graph-node graph-${step.kind}`;
  button.dataset.status = step.status ?? 'idle';
  button.dataset.executionId = step.executionId ?? '';
  button.title = label;
  button.setAttribute('aria-label', step.order ? t('Step {0} · {1}', step.order, label) : label);
  button.style.left = `${step.x - step.width / 2}px`;
  button.style.top = `${step.y - step.height / 2}px`;
  button.style.width = `${step.width}px`; button.style.height = `${step.height}px`;
  const key = JSON.stringify([step.kind, step.order, step.label, caption, status, elapsed]);
  if (button.dataset.content === key) return;
  button.dataset.content = key;
  button.innerHTML = `<span class="graph-glyph">${iconHtml(icons[step.kind])}</span><strong>${escapeHtml(step.label)}</strong>
    ${step.order ? `<span class="graph-order">${String(step.order).padStart(2, '0')}</span>` : ''}
    <span class="graph-caption">${escapeHtml(caption)}</span>
    ${status ? `<span class="graph-status">${step.status ? iconHtml(glyphs[step.status] ?? 'circle-large-outline') : ''}${escapeHtml(status)}</span>` : ''}
    <span class="graph-duration">${elapsed}</span>`;
}

export class WorkflowGraphView {
  private readonly panel = get('graph-panel');
  private readonly viewport = get('graph-viewport');
  private readonly surface = get('graph-surface');
  private readonly overlay = get<HTMLDialogElement>('graph-dialog');
  private readonly inspector = get<HTMLDialogElement>('node-dialog');
  private readonly buttons = new Map<string, HTMLButtonElement>();
  private project?: Project;
  private run?: RunRecord;
  private graph?: WorkflowGraph;
  private definition = false;
  private scale = 1;
  private fit = false;
  private viewportWidth = 0;
  private signature = '';
  private selected?: string;
  private frame?: number;

  constructor() {
    get('graph-run').onclick = () => this.mode(false);
    get('graph-definition').onclick = () => this.mode(true);
    get('zoom-out').onclick = () => this.zoom(this.scale - 0.1);
    get('zoom-in').onclick = () => this.zoom(this.scale + 0.1);
    get('graph-scale').onclick = () => this.zoom(1);
    get('fit-graph').onclick = () => this.zoom(1, true);
    get('close-node').onclick = () => this.inspector.close();
    get('previous-node').onclick = () => this.step(-1);
    get('next-node').onclick = () => this.step(1);
    this.inspector.addEventListener('close', () => {
      if (this.selected) this.buttons.get(this.selected)?.classList.remove('selected');
      this.selected = undefined;
    });
    get('expand-graph').onclick = () => {
      if (this.overlay.open) { this.overlay.close(); return; }
      this.overlay.append(this.panel); this.overlay.showModal();
      this.expandButton(true); this.draw(true);
    };
    this.overlay.addEventListener('close', () => {
      get('flow-view').append(this.panel); this.expandButton(false); this.draw(true);
    });
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => {
      if (!this.viewport.clientWidth) return;
      if (this.viewportWidth !== this.viewport.clientWidth) this.draw();
      else if (this.fit) this.zoom(1, true);
    }).observe(this.viewport);
    let drag: { x: number; y: number; id: number } | undefined;
    this.viewport.addEventListener('pointerdown', event => {
      if (event.pointerType === 'touch' || event.button !== 0 || (event.target as Element).closest('button')) return;
      drag = { x: event.clientX + this.viewport.scrollLeft, y: event.clientY + this.viewport.scrollTop, id: event.pointerId };
      this.viewport.setPointerCapture(event.pointerId); this.viewport.classList.add('dragging');
    });
    this.viewport.addEventListener('pointermove', event => {
      if (!drag || drag.id !== event.pointerId) return;
      this.viewport.scrollLeft = drag.x - event.clientX; this.viewport.scrollTop = drag.y - event.clientY;
    });
    this.viewport.addEventListener('lostpointercapture', () => { drag = undefined; this.viewport.classList.remove('dragging'); });
  }

  private expandButton(expanded: boolean): void {
    const button = get('expand-graph');
    button.title = button.ariaLabel = expanded ? t('Exit expanded graph') : t('Expand graph');
    updateIcon(button, expanded ? 'screen-normal' : 'screen-full');
  }

  clear(): void {
    if (this.frame !== undefined) { cancelAnimationFrame(this.frame); this.frame = undefined; }
    if (this.inspector.open) this.inspector.close();
    if (this.overlay.open) this.overlay.close();
    this.run = undefined; this.project = undefined; this.graph = undefined;
    this.definition = false; this.signature = '';
    this.buttons.clear(); this.surface.replaceChildren(); get('node-detail').replaceChildren();
  }

  update(project: Project, run: RunRecord): void {
    const first = this.run?.id !== run.id;
    const streaming = !first && run.status === 'running' && this.run?.status === 'running';
    if (first) this.clear();
    this.project = project; this.run = run;
    const hasDefinition = !!projectExecution(project, run.entrypointId)?.children.length;
    get('graph-definition').hidden = !hasDefinition;
    if (!hasDefinition) this.definition = false;
    if (!streaming) this.draw(first);
    else if (this.frame === undefined) this.frame = requestAnimationFrame(() => { this.frame = undefined; this.draw(); });
  }

  tick(): void {
    if (!this.graph || this.definition) return;
    const now = Date.now();
    for (const step of this.graph.nodes) {
      if (step.status !== 'running') continue;
      const value = step.detail.startedAt;
      const started = typeof value === 'number' ? value : Date.parse(String(value));
      const elapsed = this.buttons.get(step.id)?.querySelector('.graph-duration');
      if (elapsed && Number.isFinite(started)) elapsed.textContent = formatRunDuration(now - started, true);
    }
  }

  private mode(definition: boolean): void {
    if (this.definition === definition) return;
    this.definition = definition; this.draw(true);
  }

  private draw(reset = false): void {
    const { run, project, viewport, definition } = this;
    if (!run || !project || get('flow-view').hidden) return;
    const width = viewport.clientWidth || 900;
    const steps = definition ? [] : executionSteps(project, run);
    // Ignore unrelated log chunks and output bytes. Keep the latest data for inspection.
    const signature = JSON.stringify(definition ? [projectExecution(project, run.entrypointId), project.definitions, project.diagnostics]
      : steps.map(({ id, label, kind, caption, status, durationMs, detail }) =>
        [id, label, kind, caption, status, durationMs, detail.startedAt, detail.endedAt, detail.outputCount]));
    if (!reset && this.signature === signature && this.viewportWidth === width) {
      if (!definition) this.graph?.nodes.forEach((item, i) => { item.detail = steps[i].detail; });
      return;
    }
    this.signature = signature;
    this.viewportWidth = width;
    const graph = this.graph = definition ? layoutProjectGraph(project, run.entrypointId) : layoutExecutionGraph(steps, width);
    this.panel.dataset.view = definition ? 'definition' : 'run';
    get('graph-run').setAttribute('aria-pressed', String(!definition));
    get('graph-definition').setAttribute('aria-pressed', String(definition));
    get('graph-count').textContent = definition || !run.nodes.length ? '' : t('Nodes · {0}', run.nodes.length);
    get('graph-note').textContent = definition ? t('Current structure, including paths outside this run.')
      : !run.nodes.length ? t('No internal nodes were recorded for this run.')
      : graph.edges.some(edge => edge.overlapping) ? t('Start order · Dashed arrows connect overlapping executions.') : t('Arrows show start order.');
    const diagnostics = get('graph-diagnostics');
    diagnostics.hidden = !graph.diagnostics.length; diagnostics.textContent = graph.diagnostics.join('\n');
    const ids = new Set(graph.nodes.map(item => item.id));
    for (const [id, button] of this.buttons) if (!ids.has(id)) { button.remove(); this.buttons.delete(id); }
    this.surface.style.width = `${graph.width}px`; this.surface.style.height = `${graph.height}px`;
    this.surface.querySelector('svg')?.remove(); this.surface.prepend(connectors(graph));
    for (const [index, step] of graph.nodes.entries()) {
      let button = this.buttons.get(step.id);
      if (!button) {
        button = document.createElement('button'); button.type = 'button';
        button.onclick = () => this.inspect(step.id);
        this.buttons.set(step.id, button);
      }
      renderStep(button, step);
      if (button !== this.surface.children[index + 1]) this.surface.insertBefore(button, this.surface.children[index + 1] ?? null);
    }
    const locate = get('graph-locate');
    const target = [...graph.nodes].reverse().find(item => item.order && item.status && item.status !== 'success')
      ?? graph.nodes.find(item => item.kind === 'result' && item.status !== 'success');
    locate.hidden = !target;
    if (target) {
      locate.dataset.status = target.status;
      locate.lastElementChild!.textContent = target.status === 'failed' || target.status === 'timed_out' ? t('Find failure')
        : target.status === 'running' || target.status === 'waiting_for_input' ? t('Current step') : t('Last step');
      locate.onclick = () => this.locate(target.id);
    }
    if (reset) {
      this.scale = Math.min(1, width / graph.width);
      this.fit = false; viewport.scrollLeft = viewport.scrollTop = 0;
    }
    this.zoom(this.scale, this.fit);
    this.tick();
    if (this.selected && this.inspector.open) this.inspect(this.selected);
  }

  private zoom(scale: number, fit = false): void {
    const graph = this.graph, view = this.viewport;
    if (!graph) return;
    const old = this.scale;
    this.fit = fit;
    this.scale = fit ? Math.min(1, (view.clientWidth || graph.width) / graph.width, (view.clientHeight || graph.height) / graph.height)
      : Math.min(2, Math.max(0.2, scale));
    const size = get('graph-size');
    this.surface.style.transform = `scale(${this.scale})`;
    size.style.width = `${graph.width * this.scale}px`; size.style.height = `${graph.height * this.scale}px`;
    get('graph-scale').textContent = `${Math.max(1, Math.round(this.scale * 100))}%`;
    get<HTMLButtonElement>('zoom-in').disabled = this.scale >= 2;
    get<HTMLButtonElement>('zoom-out').disabled = this.scale <= 0.2;
    if (old !== this.scale) {
      view.scrollLeft = (view.scrollLeft + view.clientWidth / 2) * this.scale / old - view.clientWidth / 2;
      view.scrollTop = (view.scrollTop + view.clientHeight / 2) * this.scale / old - view.clientHeight / 2;
    }
  }

  private locate(id: string): void {
    const button = this.buttons.get(id);
    if (!button) return;
    if (this.scale < 0.8) this.zoom(1);
    button.focus({ preventScroll: true });
    button.scrollIntoView({ block: 'center', inline: 'center' });
  }

  private inspect(id: string): void {
    if (!this.graph) return;
    const index = this.graph.nodes.findIndex(step => step.id === id);
    if (index < 0) { this.inspector.close(); return; }
    if (this.selected) this.buttons.get(this.selected)?.classList.remove('selected');
    this.selected = id;
    this.buttons.get(id)?.classList.add('selected');
    showDetails(this.graph.nodes[index], this.definition, index, this.graph.nodes.length);
  }

  private step(direction: number): void {
    if (!this.graph) return;
    const index = this.graph.nodes.findIndex(step => step.id === this.selected);
    const step = this.graph.nodes[index + direction];
    if (step) { this.buttons.get(step.id)?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); this.inspect(step.id); }
  }
}
