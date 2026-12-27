import { nativeViewAssets } from './conversation-view';
import { createProjectActions } from './workflow-actions';
import type { Controller } from './workflow-controller';
import type { StudioHistoryAccess } from './studio-workflow-access';
import type { Project, Runtime } from './workflow-types';

type Message = Record<string, any>;
export interface WorkflowTarget { entryId: string; viewId: string; mode: 'workspace' | 'run'; runId?: string }
export interface WorkflowView {
  render(proof: string, depth?: number): Promise<string>;
  request(message: Message): Promise<Message[]>;
}
export type OpenRunView = (source: { projectId: string; entryId: string; userId?: string; signal: AbortSignal }, target: WorkflowTarget) => Promise<WorkflowView>;

const reads = new Set(['ready', 'workflow-output-page', 'workflow-history', 'workflow-select', 'open-entry-card', 'preview-entry-card', 'trace']);
const writes = new Set(['workflow-run', 'workflow-stop', 'workflow-resume', 'workflow-rerun', 'workflow-draft',
  'workflow-rename', 'workflow-delete', 'workflow-pin', 'resolve', 'upload']);

/** The parent Kanban receives only a single-use navigation URL, never the native channel or its proof. */
export function createRunView(options: {
  project: Project; controller: Controller; runtime: Runtime; target: WorkflowTarget; assets: string; language: string;
  access?: StudioHistoryAccess; current(): boolean; revision(): number; parameters(): number; changed(): void;
  publicState(value: unknown): any; serverInstanceId: string;
  resolveEntryCard?(reference: { runId: string; cardId: string }, message:Message): Promise<Message>;
}): WorkflowView {
  const { project, controller, runtime, target, access } = options;
  // A settings update invalidates pending parameter resolutions, not the selected run.
  const actions = createProjectActions(controller, runtime, project, () => options.revision() + options.parameters(), options.changed, true, options.publicState);
  let parameters = options.parameters();
  const pinned = target.mode === 'run';
  let selected = target.runId ?? controller.workspace.selectedId, revision = 0;
  const check = () => {
    if (!options.current()) throw Object.assign(new Error('Workflow view expired.'), { code: 'KANBAN_BRIDGE_SESSION_INVALID' });
    if (parameters !== options.parameters()) {
      parameters = options.parameters();
      actions.invalidate();
    }
  };
  check();
  if (target.runId && !controller.runs.some(run => run.id === target.runId)) throw new Error('Run no longer exists.');
  const snapshot = () => {
    const state = actions.state({ id: selected });
    if (pinned && !state.run) throw new Error('Run no longer exists.');
    const own = !!selected && state.occupiedIds.includes(selected);
    return options.publicState({ ...state, type: 'state', project, serverInstanceId: options.serverInstanceId,
      stateRevision: ++revision, authenticationRevision: options.revision(), parameterRevision: parameters, runtimeStorage: { ready: true },
      ...(pinned && { runs: [], drafts: {}, history: { total: 0, hasMore: false }, running: own, runningCount: Number(own),
        occupiedId: own ? selected : undefined, occupiedRun: own ? state.run : undefined,
        occupiedIds: own ? [selected] : [], occupiedRuns: own ? [state.run] : [] }) });
  };
  return {
    async request(message) {
      check();
      if (!message || !reads.has(message.type) && !writes.has(message.type)) throw new Error('Unsupported Workflow view action.');
      const execute = async () => {
        check();
        if (message.type === 'trace') {
          if (!options.resolveEntryCard || !selected || selected !== message.runId) throw new Error('Workflow view target changed.');
          // The ordinary view state deliberately omits events and paged output.
          const run = await controller.materialize(selected);
          check();
          if (!run || selected !== message.runId || run.id !== selected) throw new Error('Workflow view target changed.');
          return [options.publicState({ type: 'state', project: { id: project.id, entryId: project.entryId, name: project.name, projectType: project.projectType }, run })];
        }
        if (message.type === 'open-entry-card' || message.type === 'preview-entry-card') {
          if (!options.resolveEntryCard || !selected || message.runId !== selected) throw new Error('Workflow view target changed.');
          const reply = await options.resolveEntryCard({ runId: selected, cardId: message.cardId }, message);
          check();
          if (message.runId !== selected) throw new Error('Workflow view target changed.');
          return [reply];
        }
        if (pinned && (!['ready','workflow-output-page','workflow-stop','workflow-resume','upload'].includes(message.type)
          || message.type === 'workflow-resume' && message.id !== selected
          || ['workflow-output-page','upload'].includes(message.type) && message.runId !== selected
          || message.type === 'workflow-stop' && (!selected || !controller.isOccupied(selected)
            || message.id !== undefined && message.id !== selected))) throw new Error('Workflow view target changed.');
        if (message.type === 'workflow-select') {
          if (message.id && !controller.runs.some(run => run.id === message.id)) throw new Error('Run no longer exists.');
          selected = message.id;
          return [snapshot()];
        }
        // An unqualified native stop means stop-all; a pinned view owns only its selected run.
        const replies = await actions.handle(pinned && message.type === 'workflow-stop' ? {...message,id:selected} : message);
        check();
        if (message.type === 'workflow-run' || message.type === 'workflow-rerun') selected = controller.workspace.selectedId;
        if (message.type === 'workflow-output-page') return options.publicState(replies);
        return [snapshot(), ...options.publicState(replies)];
      };
      return access ? access.run(reads.has(message.type) ? 'read' : 'write', execute) : execute();
    },
    async render(proof, depth = 0) {
      const { js, css } = await nativeViewAssets(options.assets, 'workflow-workspace');
      check();
      const init = JSON.stringify({ type: 'steamharness:workflow-native', viewId: target.viewId, proof, entryId: target.entryId }).replace(/</g, '\\u003c');
      return `<!doctype html><html lang="${options.language === 'zh-CN' ? 'zh-CN' : 'en'}" data-workflow-layout="${pinned ? 'run' : 'workspace'}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head>
<body data-surface="editor" data-account-host="true"${options.resolveEntryCard ? '' : ' data-remote-viewer="true"'}><div id="app"></div><script nonce="__STEAMHARNESS_KANBAN_NONCE__">
(()=>{const {port1,port2}=new MessageChannel();let saved;
addEventListener('message',e=>{if(e.source!==null && !['steamharness:kanban-ready','steamharness:kanban-bridge-request'].includes(e.data?.type))e.stopImmediatePropagation()},true);
port1.onmessage=({data})=>{if(data.type==='theme'){document.documentElement.dataset.theme=data.theme;document.documentElement.toggleAttribute('data-studio-trace',data.trace===true);return;}
dispatchEvent(new MessageEvent('message',{data}));};
Object.defineProperty(globalThis,'acquireVsCodeApi',{value:()=>({getState:()=>saved,setState:value=>{saved=value},postMessage:message=>port1.postMessage(message)})});
let hostWindow=parent.parent;for(let i=0;i<${depth};i++)hostWindow=hostWindow.parent;
hostWindow.postMessage(${init},location.origin,[port2]);
addEventListener('pagehide',()=>{port1.postMessage({type:'dispose'});port1.close()},{once:true});})();
</script><script nonce="__STEAMHARNESS_KANBAN_NONCE__">${js}</script></body></html>`;
    },
  };
}
