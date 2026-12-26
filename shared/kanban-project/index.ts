import { createRunClients, validateWorkflowCall, type WorkflowClient } from './workflow';
import { createBoardClients, validateBoardCall, type KanbanClient } from './boards';
import { createProjectLookup, type ImportedProject, type ProjectImports } from '@steamharness/project-manifest';
import { createPreviewMount } from './preview';
import { createDependencyClients } from './dependency-clients';
export * from './boards';
export * from './workflow';
export * from './workflow-input';
import type { ParamDefinition } from "./run-workspace/types";
import { createKanbanMethodsBridgeScript, type KanbanBrowserMethodsApi } from "./methods";
import { installProjectKeyboardBridge } from "./keyboard";
import { installProjectCopyBridge } from "./copy";
export * from "./methods";
export * from "./keyboard";
export * from "./copy";


export const KANBAN_MANIFEST_FILE = "kanban.json";
export const KANBAN_ENTRY_FILE = "index.html";
export const KANBAN_ARTIFACT_DIR = ".";
export const KANBAN_MANIFEST_VERSION = 1;
export const KANBAN_CONFIGURATION_CHANGE_EVENT = "steamharness:kanban-configuration-change";
export const KANBAN_PRESENTATION_CHANGE_EVENT = "steamharness:kanban-presentation-change";
export const KANBAN_PRESENTATION_MESSAGE = "steamharness:kanban-presentation";
export const KANBAN_PREVIEW_READY_MESSAGE = "steamharness:kanban-ready";
export const KANBAN_BRIDGE_REQUEST_MESSAGE = "steamharness:kanban-bridge-request";
export const KANBAN_BRIDGE_RESPONSE_MESSAGE = "steamharness:kanban-bridge-response";
export const KANBAN_BRIDGE_REQUEST_TIMEOUT_MS = 15_000;
export const KANBAN_ENTRY_BRIDGE_REQUEST_TIMEOUT_MS = 120_000;
export const KANBAN_FILE_BRIDGE_REQUEST_TIMEOUT_MS = 120_000;
export const KANBAN_BRIDGE_MAX_PENDING_REQUESTS = 16;
export const KANBAN_PREVIEW_CAPABILITY_REFRESH_LEAD_MS = 60_000;
export const KANBAN_PREVIEW_CAPABILITY_RETRY_MS = 15_000;

export type KanbanParamControl = "text" | "textarea" | "radio" | "select" | "checkboxes";

export interface KanbanParamDefinition extends Omit<ParamDefinition, "control"> {
  control?: KanbanParamControl;
}

export interface KanbanManifest {
  version: 1;
  params: KanbanParamDefinition[];
}

export type KanbanConfigurationValues = Record<string, string>;

export interface KanbanConfiguration {
  id: string;
  name: string;
  values: KanbanConfigurationValues;
  createdAt: string;
  updatedAt: string;
}

export interface KanbanInjectedConfiguration {
  id: string;
  name: string;
  params: Record<string, unknown>;
}

export type KanbanPresentationMode = "fullscreen" | "phone" | "tablet" | "card";

export interface KanbanPresentation {
  /** Ephemeral, per-view data. Never merged into the saved configuration. */
  params?: Record<string, unknown>;
  mode: KanbanPresentationMode;
  /** Live entry only. A read-only resource preview is not an addressable board. */
  instanceId?: string;
}

import { assertConversationUi } from "./conversation";
import type { KanbanConversationUi } from "./conversation";
import { botTurn, createBoardBot, createBotClients, type KanbanBotEntry } from './bots';
export * from './bots';
export * from "./conversation";

export interface KanbanConversationViewTarget {
  entryId: string;
  conversationId: string;
  existingOnly?: boolean;
  draft?: string;
  locale?: KanbanRuntimeLocale;
  ui?: KanbanConversationUi;
  submit?: { entryId: string; entrypointId: string; payload: Record<string, KanbanJsonValue> };
}

export interface KanbanBrowserApi {
  entries: {
    list(): Promise<{ entryId: string; name: string; type: string; status: string }[]>;
    project(alias:string): ImportedProject<KanbanBotEntry,WorkflowClient,KanbanClient>;
    bot(entryId:string): KanbanBotEntry;
    workflow(entryId: string): WorkflowClient;
    kanban(entryId: string): KanbanClient;
  };
  getConfiguration(): KanbanInjectedConfiguration;
  getPresentation(): KanbanPresentation;
  getRuntimeLocale(): Promise<KanbanRuntimeLocale>;
  studio: { getLocalAnalysis(): Promise<unknown> };
  methods: KanbanBrowserMethodsApi;
}

export type KanbanRuntimeLocale = "zh-CN" | "en";

export type KanbanJsonValue =
  | null
  | boolean
  | number
  | string
  | KanbanJsonValue[]
  | { [key: string]: KanbanJsonValue };

export type KanbanBridgeOperation =
  | 'entries.preview'
  | 'entries.project'
  | "entries.list"
  | "entries.workflow"
  | "entries.kanban"
  | "conversations.list"
  | "conversations.openView"
  | "conversations.viewMessage"
  | "conversations.closeView"
  | "runtime.getLocale"
  | "studio.getLocalAnalysis"
  | "files.readFile";

export interface KanbanBridgeCall {
  requestId: string;
  operation: KanbanBridgeOperation;
  input: Record<string, unknown>;
}

export interface KanbanBridgeError {
  code: string;
  message: string;
  detail?: string;
  category?: "timeout" | "cancelled" | "connection" | "permission" | "missing" | "other";
  diagnosticId?: string;
}

const KANBAN_BRIDGE_SAFE_ERRORS = {
  PROJECT_DEPENDENCY_UNBOUND: 'Project dependency is not bound.',
  PROJECT_CAPABILITY_DENIED: 'The project dependency does not allow this operation.',
  PROJECT_HISTORY_DENIED: 'This resource does not belong to the dependency.',
  PROJECT_CALL_FAILED: 'The target project could not complete the operation.',
  PROJECT_BINDING_CHANGED: 'The project dependency changed.',
  PROJECT_HOST_UNAVAILABLE: 'The target project is unavailable.',
  ENTRY_CALL_CYCLE: 'Circular entry call or maximum call depth exceeded.',
  KANBAN_EMBED_CYCLE: 'A Kanban cannot embed itself or one of its parent boards.',
  KANBAN_EMBED_LIMIT: 'Too many nested Kanban views. Close an unused view and try again.',
  KANBAN_METHOD_INSTANCE_UNAVAILABLE: 'This Kanban instance closed or changed. List instances again.',
  KANBAN_METHOD_UNAVAILABLE: 'The target Kanban does not provide this method.',
  KANBAN_METHOD_TIMEOUT: 'The Kanban method timed out. Check the result before retrying.',
  KANBAN_METHOD_STALE: 'The Kanban configuration changed. List instances again.',
  KANBAN_METHOD_BUSY: 'Too many Kanban method calls are pending.',
  ENTRY_RUNTIME_UNAVAILABLE: "Open this project in a local SteamHarness CLI or Studio execution host.",
  KANBAN_BRIDGE_INVALID_REQUEST: "The Kanban bridge request is invalid.",
  KANBAN_BRIDGE_BUSY: "Too many Kanban bridge requests are pending.",
  KANBAN_BRIDGE_TIMEOUT: "Kanban bridge request timed out.",
  KANBAN_BRIDGE_UNAVAILABLE: "Kanban project data is unavailable in this host.",
  KANBAN_BRIDGE_SESSION_INVALID: "The Kanban preview session is invalid or expired.",
  KANBAN_BRIDGE_SERVER_ERROR: "Kanban project data operation failed.",
  CONVERSATION_OWNED_ELSEWHERE: "This conversation is open or running in another window. Read it here or start a new conversation.",
  KANBAN_CONVERSATION_VIEW_LIMIT: "Too many embedded conversations are open. Close one and try again.",
  KANBAN_SUBMISSION_REJECTED: "The Workflow rejected the message.",
  KANBAN_SUBMISSION_INVALID_RECEIPT: "The Workflow did not return a valid message receipt.",
  KANBAN_DATA_OPERATION_FAILED: "Kanban project data operation failed.",
  KANBAN_FILE_UNAVAILABLE: "Kanban file is unavailable in this project.",
  KANBAN_FILE_TOO_LARGE: "Kanban files cannot exceed 50 MiB.",
} as const;

const KANBAN_BRIDGE_CALL_FIELDS = new Set(["requestId", "operation", "input"]);
const KANBAN_BRIDGE_INPUT_FIELDS: Record<KanbanBridgeOperation, readonly string[]> = {
  'entries.preview': ['alias','entryId','kind','bindingId','runId','sessionId','requestId','phase'],
  'entries.project': ['alias','entryId','kind','input','bindingId'],
  "entries.list": [],
  "entries.kanban": ["entryId", "action", "viewId", "method", "params", "requestId", "args", "instanceId", "configurationId"],
  "conversations.list": ["entryId"],
  "entries.workflow": ["entryId", "action", "entrypointId", "params", "requestId", "title", "runId", "page", "fileId", "offset", "limit", "from", "to", "at", "position", "direction", "mode", "viewId"],
  "conversations.openView": ["entryId", "conversationId", "existingOnly", "viewId", "documentId", "draft", "locale", "submit", "ui"],
  "conversations.viewMessage": ["viewId", "message"],
  "conversations.closeView": ["viewId"],
  "runtime.getLocale": [],
  "studio.getLocalAnalysis": [],
  "files.readFile": ["fileId"],
};

export interface KanbanProjectStructure {
  projectType: "kanban";
  name: string;
  artifactDir: string;
  entry: string;
  manifest?: KanbanManifest;
}

export interface KanbanArtifactConfig {
  webApp?: import("@steamharness/project-manifest").ProjectWebApp;
  artifactDir: string;
  entry: string;
}

export interface KanbanPreviewCapabilityRefreshFailure {
  expired: boolean;
}

export interface KanbanPreviewCapabilityRefreshOptions {
  expiresAt?: string;
  refresh: () => Promise<void> | void;
  onFailure?: (error: unknown, state: KanbanPreviewCapabilityRefreshFailure) => void;
  now?: () => number;
}

export function getKanbanPreviewCapabilityRefreshDelay(
  expiresAt: string | undefined,
  now = Date.now(),
): number | undefined {
  if (!expiresAt) return undefined;
  const expiresAtMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresAtMs)) return undefined;
  return Math.max(0, expiresAtMs - now - KANBAN_PREVIEW_CAPABILITY_REFRESH_LEAD_MS);
}

export function scheduleKanbanPreviewCapabilityRefresh(
  options: KanbanPreviewCapabilityRefreshOptions,
): () => void {
  const now = options.now ?? Date.now;
  const initialDelay = getKanbanPreviewCapabilityRefreshDelay(options.expiresAt, now());
  if (initialDelay === undefined) return () => undefined;

  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (delay: number) => {
    timer = setTimeout(() => void attempt(), delay);
  };
  const attempt = async () => {
    try {
      await options.refresh();
    } catch (error) {
      if (cancelled) return;
      // A transient renewal failure must retry before the existing
      // capability expires instead of leaving long-lived pages with dead assets.
      schedule(KANBAN_PREVIEW_CAPABILITY_RETRY_MS);
      options.onFailure?.(error, {
        expired: options.expiresAt !== undefined && Date.parse(options.expiresAt) <= now(),
      });
    }
  };

  schedule(initialDelay);
  return () => {
    cancelled = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}

/** Derive static artifact paths from a registered Kanban entry. */
export function readKanbanEntryConfig(entry: { type: string; entry: string; webApp?: import("@steamharness/project-manifest").ProjectWebApp }): KanbanArtifactConfig {
  if (entry.type !== "kanban" || !/\.html$/i.test(entry.entry) || entry.entry.includes("\\") || entry.entry.startsWith("/") || entry.entry.split("/").some(segment => !segment || segment === "." || segment === ".." || [".git","node_modules"].includes(segment.toLowerCase()))) throw new Error("A safe registered Kanban HTML entry is required.");
  const segments = entry.entry.split("/");
  const filename = segments.pop()!;
  return { artifactDir: segments.join("/") || ".", entry: filename, ...(entry.webApp ? { webApp: entry.webApp } : {}) };
}

export function createKanbanArtifactEntryPath(config: KanbanArtifactConfig): string {
  return config.artifactDir === KANBAN_ARTIFACT_DIR
    ? config.entry
    : `${config.artifactDir}/${config.entry}`;
}

export function encodeKanbanAssetUrlPath(filePath: string): string {
  return filePath.split("/").map((part) => encodeURIComponent(part)).join("/");
}

export function readKanbanAssetMimeType(filePath: string): string {
  const normalized = filePath.split(/[?#]/, 1)[0]?.toLowerCase() ?? "";
  const extension = normalized.includes(".") ? `.${normalized.split(".").at(-1)}` : "";
  switch (extension) {
    case ".html":
    case ".htm": return "text/html; charset=utf-8";
    case ".css": return "text/css; charset=utf-8";
    case ".js":
    case ".mjs": return "text/javascript; charset=utf-8";
    case ".json":
    case ".map": return "application/json; charset=utf-8";
    case ".webmanifest": return "application/manifest+json; charset=utf-8";
    case ".svg": return "image/svg+xml";
    case ".png": return "image/png";
    case ".jpg":
    case ".jpeg": return "image/jpeg";
    case ".gif": return "image/gif";
    case ".webp": return "image/webp";
    case ".avif": return "image/avif";
    case ".ico": return "image/x-icon";
    case ".woff": return "font/woff";
    case ".woff2": return "font/woff2";
    case ".ttf": return "font/ttf";
    case ".otf": return "font/otf";
    case ".eot": return "application/vnd.ms-fontobject";
    case ".wasm": return "application/wasm";
    case ".mp3": return "audio/mpeg";
    case ".ogg": return "audio/ogg";
    case ".wav": return "audio/wav";
    case ".mp4": return "video/mp4";
    case ".webm": return "video/webm";
    case ".txt": return "text/plain; charset=utf-8";
    case ".xml": return "application/xml; charset=utf-8";
    case ".pdf": return "application/pdf";
    default: return "application/octet-stream";
  }
}

export function createKanbanExecutionUnsupportedMessage(projectName: string): string {
  return `Kanban project "${projectName}" is a static HTML project and does not support workflow execution.`;
}

export function parseKanbanManifest(value: unknown): KanbanManifest {
  if (!isRecord(value)) {
    throw new Error("kanban.json root must be an object.");
  }
  if (value["version"] !== KANBAN_MANIFEST_VERSION) {
    throw new Error(`kanban.json version must be ${KANBAN_MANIFEST_VERSION}.`);
  }
  const rawParams = value["params"];
  if (!Array.isArray(rawParams)) {
    throw new Error("kanban.json params must be an array.");
  }

  const names = new Set<string>();
  const params = rawParams.map((param, index) => parseParam(param, index, names));
  return { version: KANBAN_MANIFEST_VERSION, params };
}

export function parseKanbanManifestText(content: string): KanbanManifest {
  try {
    return parseKanbanManifest(JSON.parse(content) as unknown);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error("kanban.json must contain valid JSON.");
    }
    throw error;
  }
}

export function createEmptyKanbanManifest(): KanbanManifest {
  return { version: KANBAN_MANIFEST_VERSION, params: [] };
}

export function createDefaultKanbanValues(
  params: ParamDefinition[],
): KanbanConfigurationValues {
  return Object.fromEntries(params.map((param) => [param.name, param.defaultValue ?? ""]));
}

export function sanitizeKanbanValues(
  params: ParamDefinition[],
  values: Record<string, unknown>,
): KanbanConfigurationValues {
  const next: KanbanConfigurationValues = {};
  for (const param of params) {
    const value = values[param.name];
    next[param.name] = typeof value === "string" ? value : param.defaultValue ?? "";
  }
  return next;
}

export function areKanbanValuesEqual(
  left: Record<string, string>,
  right: Record<string, string>,
): boolean {
  const leftKeys = Object.keys(left);
  return leftKeys.length === Object.keys(right).length &&
    leftKeys.every((key) => left[key] === right[key]);
}

export function createInjectedKanbanParams(
  params: ParamDefinition[],
  values: KanbanConfigurationValues,
): Record<string, unknown> {
  return Object.fromEntries(params.map((param) => [
    param.name,
    parseInjectedValue(param, values[param.name] ?? param.defaultValue ?? ""),
  ]));
}

export interface EmbeddedBoardChannel { viewId: string; proof: string; depth: number }
export function createKanbanBridgeScript(
  configuration: KanbanInjectedConfiguration,
  nonce: string,
  embedded?: EmbeddedBoardChannel,
  imports?: ProjectImports,
  dependencies = false,
): string {
  const initial = JSON.stringify(configuration).replaceAll("<", "\\u003c");
  const safeNonce = JSON.stringify(nonce);
  const eventName = JSON.stringify(KANBAN_CONFIGURATION_CHANGE_EVENT);
  const readyMessage = JSON.stringify(KANBAN_PREVIEW_READY_MESSAGE);
  const requestMessage = JSON.stringify(KANBAN_BRIDGE_REQUEST_MESSAGE);
  const responseMessage = JSON.stringify(KANBAN_BRIDGE_RESPONSE_MESSAGE);
  const presentationMessage = JSON.stringify(KANBAN_PRESENTATION_MESSAGE);
  const presentationEvent = JSON.stringify(KANBAN_PRESENTATION_CHANGE_EVENT);
  const safeErrorMessages = JSON.stringify(KANBAN_BRIDGE_SAFE_ERRORS);
  return `<script nonce=${safeNonce}>(function(){
let current=${initial};
let presentation={mode:"fullscreen"};
${embedded ? `const {port1,port2}=new MessageChannel();
const hostPost=message=>port1.postMessage(message);
const onHost=listener=>port1.addEventListener('message',listener);
let hostWindow=window.parent;
for(let i=0;i<${embedded.depth};i++)hostWindow=hostWindow.parent;
hostWindow.postMessage(${JSON.stringify({type:'steamharness:board-connect',viewId:embedded.viewId,proof:embedded.proof}).replaceAll('<','\\u003c')},location.origin,[port2]);
port1.start();
window.addEventListener('pagehide',()=>{hostPost({type:'steamharness:board-close'});port1.close();},{once:true});
onHost(({data})=>{if(data?.type==='steamharness:kanban-theme'&&['light','dark'].includes(data.theme)){
  document.documentElement.dataset.theme=data.theme;document.documentElement.style.colorScheme=data.theme;
  window.dispatchEvent(new CustomEvent('steamharness:kanban-theme-change',{detail:{theme:data.theme}}));
}});` : `const hostPost=message=>window.parent.postMessage(message,'*');
const onHost=listener=>window.addEventListener('message',event=>{if(event.source===window.parent)listener(event);});`}
let keyboardHost=false,editHost=false;
(${installProjectKeyboardBridge.toString()})(window,()=>keyboardHost,event=>hostPost({type:"steamharness:kanban-keyboard",version:1,nonce:${safeNonce},event}));
onHost(event=>{
  if(event.data?.nonce===${safeNonce}&&event.data.type==="steamharness:kanban-keyboard-host")keyboardHost=event.data.version===1&&event.data.enabled===true;
});
let sequence=0;
const safeErrorMessages=${safeErrorMessages};
const pending=new Map();
const conversationViews=new Map();
const copyRequests=new Map();
let contextConversation;
window.document?.addEventListener("pointerdown",()=>{contextConversation=undefined;},true);
const copyText=text=>{
  if(typeof text!=="string"||text.length>1000000||copyRequests.size>=16)return Promise.resolve(false);
  const requestId="copy-"+Date.now().toString(36)+"-"+(++sequence);
  return new Promise(resolve=>{
    const timer=window.setTimeout(()=>{copyRequests.delete(requestId);resolve(false);},10000);
    copyRequests.set(requestId,{resolve,timer});
    hostPost({type:"steamharness:kanban-copy",version:1,nonce:${safeNonce},requestId,text});
  });
};
const contextMenu=(value,sourceFrame)=>{
  if(!editHost)return;
  const rect=sourceFrame?.getBoundingClientRect();
  hostPost({type:"steamharness:kanban-contextmenu",version:1,nonce:${safeNonce},...value,
    x:rect?rect.left+value.x*rect.width/(sourceFrame.clientWidth||rect.width||1):value.x,
    y:rect?rect.top+value.y*rect.height/(sourceFrame.clientHeight||rect.height||1):value.y});
};
const copyBridge=window.document?.addEventListener?(${installProjectCopyBridge.toString()})(window,{enabled:()=>editHost,writeText:copyText,
  contextMenu:value=>{contextConversation=undefined;contextMenu(value);},
  delegate:(command,restoreFocus,clipboardData)=>{
    const contextual=restoreFocus&&contextConversation;
    const view=[...conversationViews.values()].find(view=>view.frame===document.activeElement)||(contextual?conversationViews.get(contextConversation):undefined);
    contextConversation=undefined;
    if(!view)return !!contextual;view.deliver({type:"conversation-edit",command,restoreFocus,clipboardData});return true;
  }}):{command:()=>false,dispose:()=>{}};
const clearConversations=()=>{for(const view of [...conversationViews.values()])view.stop();};
const clone=()=>JSON.parse(JSON.stringify(current));
const createError=(message,code,operation,diagnosticId,category)=>{const error=new Error(message);for(const [key,value] of Object.entries({code,operation,diagnosticId,category}))if(value)Object.defineProperty(error,key,{value,enumerable:true});return error;};
const describeError=(message,code,operation,diagnosticId,category)=>createError(message+" ["+["operation: "+operation,"code: "+code,...(category&&category!=="other"?["category: "+category]:[]),...(diagnosticId?["diagnostic: "+diagnosticId]:[])].join("; ")+"]",code,operation,diagnosticId,category);
const invalidRequest=()=>createError("The Kanban bridge request is invalid.","KANBAN_BRIDGE_INVALID_REQUEST");
const isSafeErrorCode=(code)=>typeof code==="string"&&Object.prototype.hasOwnProperty.call(safeErrorMessages,code);
const isJsonValue=(value,seen=new Set())=>{
  if(value===null||typeof value==="string"||typeof value==="boolean")return true;
  if(typeof value==="number")return Number.isFinite(value);
  if(typeof value!=="object"||seen.has(value))return false;
  seen.add(value);
  let valid=false;
  try{valid=Array.isArray(value)?value.every((item)=>isJsonValue(item,seen)):Object.getPrototypeOf(value)===Object.prototype&&Object.values(value).every((item)=>isJsonValue(item,seen));}
  catch{return false;}
  finally{seen.delete(value);}
  return valid;
};
const ready=()=>{hostPost({type:${readyMessage},nonce:${safeNonce},documentId:methodDocumentId});publishKanbanMethods();};
const request=(operation,input)=>{
  input=Object.fromEntries(Object.entries(input).filter(([,value])=>value!==undefined));
  if(!isJsonValue(input))return Promise.reject(invalidRequest());
  if(pending.size>=${KANBAN_BRIDGE_MAX_PENDING_REQUESTS})return Promise.reject(createError("Too many Kanban bridge requests are pending.","KANBAN_BRIDGE_BUSY"));
  const requestId=Date.now().toString(36)+"-"+(++sequence).toString(36);
  return new Promise((resolve,reject)=>{
    const timeout=window.setTimeout(()=>{pending.delete(requestId);reject(describeError("Kanban bridge request timed out.","KANBAN_BRIDGE_TIMEOUT",operation));},operation.startsWith("files.")?${KANBAN_FILE_BRIDGE_REQUEST_TIMEOUT_MS}:(operation==="entries.project"||operation==="entries.workflow"||operation==="entries.kanban"||operation==="conversations.viewMessage")?${KANBAN_ENTRY_BRIDGE_REQUEST_TIMEOUT_MS}:${KANBAN_BRIDGE_REQUEST_TIMEOUT_MS});
    pending.set(requestId,{resolve,reject,timeout,operation});
    try{hostPost({type:${requestMessage},nonce:${safeNonce},requestId,operation,input});}
    catch{window.clearTimeout(timeout);pending.delete(requestId);reject(invalidRequest());}
  });
};
${createKanbanMethodsBridgeScript(nonce)}
// tsx decorates named callbacks in development. The serialized client has no module scope.
const __name=fn=>fn;
const mountPreview=(${createPreviewMount.toString()})(request,invalidRequest);
const workflows=(${createRunClients.toString()})(request,invalidRequest,undefined,undefined,mountPreview);
const boards=(${createBoardClients.toString()})(request,invalidRequest,mountPreview);
const project=(${createProjectLookup.toString()})(${JSON.stringify(imports ?? {}).replaceAll('<','\\u003c')},'kanban'${dependencies && imports ? `,(${createDependencyClients.toString()})(request,invalidRequest,(${createRunClients.toString()}),(${createBoardClients.toString()}),(${createBotClients.toString()}),(${createBoardBot.toString()}),(${botTurn.toString()}),mountPreview)` : ''});
const entries=Object.freeze({project,list:()=>request('entries.list',{}),bot:entryId=>(${createBoardBot.toString()})(entryId,bots.bot(entryId),(${botTurn.toString()})),workflow:workflows.workflow,kanban:boards.kanban});
window.addEventListener('pagehide',boards.clear);
window.addEventListener('pagehide',workflows.clear);
const bots=(${createBotClients.toString()})({request,connect:(target,receiveState,reportError,invalidate)=>{
  target=JSON.parse(JSON.stringify(target));
  delete target.receiptId;
  let viewId='bot-'+crypto.randomUUID();
  let disposed=false,renderer,revision=-1,offset=0,connected=false,mountSequence=0;
  const check=()=>{if(disposed)throw createError('Bot session expired.','KANBAN_BRIDGE_SESSION_INVALID');};
  const deliver=message=>{
    if(disposed)return;
    if(message.type==='bot-closed'){invalidate();return;}
    if(message.type==='bot-state'){
      if(message.value.revision<=revision)return;
      revision=message.value.revision;target.conversationId=message.value.conversationId;receiveState({...message.value,revision:revision+offset});return;
    }
    if(message.type==='error')reportError(createError(message.message,message.code));
    renderer?.deliver(message);
  };
  const command=async(message,fromClient=false)=>{
    check();const sent=viewId;
    const replies=await request('conversations.viewMessage',{viewId,message});
    check();if(sent!==viewId)throw invalidRequest();
    // API receipts and diagnostic previews belong to their caller, not the native composer.
    for(const m of replies)if(!fromClient||['bot-state','state','conversation-selected'].includes(m.type))deliver(m);
    return replies;
  };
  const release=()=>{if(!connected)return;connected=false;request('conversations.closeView',{viewId}).catch(()=>{});};
  const start=async()=>{
    const result=await request('conversations.openView',{...target,viewId,documentId:methodDocumentId});
    connected=true;
    if(disposed){release();check();}
    delete target.draft;
    target.existingOnly=true;
    for(const message of result.messages)deliver(message);
  };
  const close=()=>{if(disposed)return;disposed=true;renderer?.stop();conversationViews.delete(viewId);release();};
  const reconnect=async()=>{
    try{await command({type:'ready'});}catch(error){
      if(disposed||error.code!=='KANBAN_BRIDGE_SESSION_INVALID')throw error;
      conversationViews.delete(viewId);connected=false;viewId='bot-'+crypto.randomUUID();conversationViews.set(viewId,channel);
      offset+=Math.max(0,revision)+1;revision=-1;await start();await renderer?.reload();
    }
    return [];
  };
  const channel={deliver,stop:invalidate,reconnect,get frame(){return renderer?.frame;}};
  conversationViews.set(viewId,channel);
  return {start,close,command:message=>command(message.type==='send'&&!target.submit?{...message,type:'entry-send'}:message,true),mount:async(container,options={})=>{
  check();
  if(!(container instanceof HTMLElement))throw invalidRequest();
  renderer?.stop();
  if(options.mode==='preview'){
    const view=await mountPreview(container,{kind:'bot',entryId:target.entryId,sessionId:target.conversationId,requestId:options.requestId},options);
    if(disposed){view.dispose();throw invalidRequest();}
    renderer={stop:view.dispose,deliver:()=>{},reload:()=>Promise.resolve()};return view;
  }
  let mode=options.mode??'conversation',mountId;
  target.ui=options.ui;
  const frame=document.createElement("iframe");
  frame.title=(target.locale||document.documentElement.lang)==="zh-CN"?"对话":"Conversation";frame.setAttribute("sandbox","allow-scripts");frame.style.cssText="width:100%;height:100%;border:0;display:block";
  const shell=document.createElement("div"),composer=document.createElement("div"),slots=options.slots||{};
  shell.dataset.conversationShell="";shell.style.cssText="display:flex;flex-direction:column;min-height:0;height:100%;position:relative";
  composer.style.cssText="position:relative;flex:none;min-height:0";
  let composerHeight=150,menuHeight=0;
  const layout=()=>{const custom=target.ui?.presentation==="composer";shell.dataset.presentation=custom?"composer":"conversation";
    if(slots.transcript)slots.transcript.hidden=!custom;
    composer.style.flex=custom?"none":"1";composer.style.height=custom?Math.min(composerHeight,container.clientHeight||composerHeight)+"px":"";
    frame.style.position=custom?"absolute":"static";frame.style.bottom=custom?"0":"";frame.style.zIndex=custom?"2":"";
    frame.style.height=custom?Math.min(composerHeight+menuHeight,container.clientHeight||composerHeight+menuHeight)+"px":"100%";};
  let closed=false,loaded=false;const backlog=[],submissions=new Map();
  const announce=event=>Promise.resolve().then(()=>{if(!closed)options.onSubmission?.(event);}).catch(()=>{});
  const forward=message=>{if(loaded)frame.contentWindow?.postMessage({type:"steamharness:conversation-message",viewId,message},"*");else if(message.type!=='state')backlog.push(message);};
  const render=message=>{if(closed)return;
    const pending=submissions.get(message.requestId);
    if(message.type==="sent"&&message.requestId&&message.receiptId){
      if(pending){announce({...pending,phase:"accepted",receiptId:message.receiptId,result:message.submissionResult});submissions.delete(message.requestId);}
      Promise.resolve().then(()=>{if(!closed)options.onSubmitted?.({requestId:message.requestId,receiptId:message.receiptId});}).catch(()=>{});
    }else if(message.type==="error"&&message.requestType==="send"&&pending){announce({...pending,phase:"failed",error:message.message});submissions.delete(message.requestId);}
    forward(message);
  };
  const receive=event=>{
    if(closed||event.source!==frame.contentWindow||event.data?.viewId!==viewId||event.data.type!=="steamharness:conversation-request")return;
    if(event.data.message?.type==="view-ready"){loaded=true;for(const message of backlog.splice(0))forward(message);return;}
    if(event.data.message?.type==="view-layout"){const height=event.data.message.composerHeight,menu=event.data.message.menuHeight;
      if(Number.isFinite(height)&&height>=40&&height<=2000&&Number.isFinite(menu)&&menu>=0&&menu<=360){composerHeight=height;menuHeight=menu;layout();}return;}
    if(event.data.message?.type==="copy"){
      const message=event.data.message;
      if(typeof message.requestId==="string"&&message.requestId.length<=128&&typeof message.text==="string")void copyText(message.text).then(ok=>deliver({type:"conversation-copy-result",requestId:message.requestId,ok}));
      return;
    }
    if(event.data.message?.type==="view-contextmenu"){
      const value=event.data.message;
      if(editHost&&Number.isFinite(value.x)&&Number.isFinite(value.y)&&typeof value.editable==="boolean"&&typeof value.selection==="boolean"){
        contextConversation=viewId;contextMenu({x:value.x,y:value.y,editable:value.editable,selection:value.selection},frame);
      }return;
    }
    if(event.data.message?.type==="view-message-card-action"){
      const {id,requestId}=event.data.message;
      const card=()=>target.ui?.messageCards?.find(card=>card.id===id&&card.requestId===requestId&&card.action);
      if(typeof id==="string"&&typeof requestId==="string"&&card())Promise.resolve().then(()=>{if(!closed&&card())return options.onMessageCardAction?.({id,requestId});}).catch(()=>{});
      return;
    }
    const message=JSON.parse(JSON.stringify(event.data.message));
    if(message?.type==="send"&&typeof message.requestId==="string"&&typeof message.text==="string"){
      const pending={requestId:message.requestId,text:message.text,createdAt:Date.now()};submissions.set(message.requestId,pending);announce({...pending,phase:"sending"});
    }
    command(message).catch(error=>render({type:"error",silent:error.code==="KANBAN_BRIDGE_UNAVAILABLE",connectionError:error.code==="KANBAN_BRIDGE_UNAVAILABLE",requestType:message?.type,requestId:message?.requestId,sessionId:target.conversationId,projectUri:message?.projectUri,errorScope:message?.errorScope,message:error.message}));
  };
  const theme=()=>deliver({type:"conversation-theme",theme:document.documentElement.dataset.theme||"light"});
  const resize=typeof ResizeObserver==="function"?new ResizeObserver(layout):undefined;
  const stop=()=>{if(closed)return;closed=true;resize?.disconnect();renderer=undefined;window.removeEventListener("message",receive);window.removeEventListener("steamharness:kanban-theme-change",theme);shell.remove();if(!disposed)command({type:'view-unmount',mountId}).catch(()=>{});};
  stop.retry=requestId=>{if(!closed&&typeof requestId==="string")forward({type:"conversation-retry",requestId});};
  let updating=Promise.resolve();stop.update=ui=>updating=updating.catch(()=>{}).then(async()=>{if(closed)return;const messages=await request("conversations.viewMessage",{viewId,message:{type:"view-ui",ui,mountId}});if(closed)return;target.ui=JSON.parse(JSON.stringify(ui));layout();for(const message of messages||[])deliver(message);});
  const reload=async()=>{
    mountId=++mountSequence;
    const replies=await command({type:'view-mount',mountId,mode,ui:target.ui??{}});
    if(closed)return;
    const documentUrl=replies.find(m=>m.type==='view-document')?.url;
    if(!documentUrl)throw invalidRequest();
    loaded=false;backlog.length=0;frame.src=new URL(documentUrl,location.href).href;
    theme();render({type:'conversation-edit-host',enabled:editHost});
  };
  renderer={deliver:render,stop,reload,frame};window.addEventListener("message",receive);window.addEventListener("steamharness:kanban-theme-change",theme);
  try{
    await reload();
    if(closed)throw invalidRequest();
    for(const name of ["header","transcript"]){if(slots[name] instanceof HTMLElement){slots[name].dataset.conversationSlot=name;if(name==="transcript")slots[name].style.cssText+=";flex:1;min-height:0;overflow:hidden";shell.append(slots[name]);}}
    composer.append(frame);shell.append(composer);if(slots.footer instanceof HTMLElement){slots.footer.dataset.conversationSlot="footer";shell.append(slots.footer);}container.append(shell);layout();resize?.observe(container);
    return Object.freeze({dispose:stop,retry:stop.retry,update:stop.update,setMode:async next=>{if(closed)throw invalidRequest();await command({type:'view-mode',mountId,mode:next});mode=next;}});
  }catch(error){stop();throw error;}
}};
}});
window.addEventListener("pagehide",clearConversations);
window.addEventListener("pagehide",()=>{copyBridge.dispose();for(const item of copyRequests.values()){window.clearTimeout(item.timer);item.resolve(false);}copyRequests.clear();});
Object.defineProperty(window,"steamHarnessKanban",{configurable:false,enumerable:true,value:Object.freeze({entries,getConfiguration:clone,getPresentation:()=>structuredClone(presentation),getRuntimeLocale:()=>request("runtime.getLocale",{}),studio:Object.freeze({getLocalAnalysis:()=>request("studio.getLocalAnalysis",{})}),methods})});
onHost(function(event){
  if(!event.data||event.data.nonce!==${safeNonce})return;
  if(event.data.type==="steamharness:kanban-edit-host"&&event.data.version===1){editHost=event.data.enabled===true;for(const view of conversationViews.values())view.deliver({type:"conversation-edit-host",enabled:editHost});return;}
  if(event.data.type==="steamharness:kanban-edit-command"&&["copy","cut","paste","selectAll","undo","redo"].includes(event.data.command)){copyBridge.command(event.data.command,event.data.restoreFocus===true,event.data.clipboardData);return;}
  if(event.data.type==="steamharness:kanban-copy-result"&&event.data.version===1){const item=copyRequests.get(event.data.requestId);if(item){copyRequests.delete(event.data.requestId);window.clearTimeout(item.timer);item.resolve(event.data.ok===true);}return;}
  if(handleKanbanMethodMessage(event.data))return;
  if(event.data.type==='steamharness:board-closed'){boards.closed(event.data.viewId);return;}
  if(event.data.type==='steamharness:workflow-changed'){workflows.changed(event.data.entryId);return;}
  if(event.data.type==="steamharness:kanban-conversation-view-connection"){
    if(event.data.status==='connected')workflows.reconnect();
    window.dispatchEvent(new CustomEvent("steamharness:kanban-connection-change",{detail:{status:event.data.status}}));
    for(const view of conversationViews.values()){view.deliver({type:"connection",status:event.data.status==="connected"?"reconnecting":event.data.status});if(event.data.status==="connected")view.reconnect().then(messages=>{for(const message of messages||[])view.deliver(message);}).catch(error=>view.deliver({type:"error",message:error.message}));}
    return;
  }
  if(event.data.type==="steamharness:kanban-conversation-view"){
    const view=conversationViews.get(event.data.viewId);if(view)for(const message of event.data.messages||[])view.deliver(message);return;
  }
  if(event.data.type===${presentationMessage}){
    const mode=event.data.presentation?.mode;
    const instanceId=event.data.presentation?.instanceId;
    const params=event.data.presentation?.params;
    if(!["fullscreen","phone","tablet","card"].includes(mode)||presentation.mode===mode&&presentation.instanceId===instanceId&&JSON.stringify(params)===JSON.stringify(presentation.params))return;
    presentation={mode,...(params&&typeof params==="object"&&!Array.isArray(params)?{params:structuredClone(params)}:{}),...(typeof instanceId==='string'&&instanceId.length<=200?{instanceId}:{})};
    window.dispatchEvent(new CustomEvent(${presentationEvent},{detail:structuredClone(presentation)}));
    return;
  }
  if(event.data.type==="steamharness:kanban-configuration"){
    // Hosts resend configuration after ready; identical snapshots must not acknowledge each other forever.
    if(JSON.stringify(event.data.configuration)===JSON.stringify(current))return;
    if(event.data.configuration?.id!==current.id){resetKanbanMethods();clearConversations();workflows.clear();boards.clear();}
    current=event.data.configuration;
    window.dispatchEvent(new CustomEvent(${eventName},{detail:clone()}));
    ready();
    return;
  }
  if(event.data.type!==${responseMessage}||typeof event.data.requestId!=="string")return;
  const entry=pending.get(event.data.requestId);
  if(!entry)return;
  pending.delete(event.data.requestId);
  window.clearTimeout(entry.timeout);
  if(event.data.ok===true)entry.resolve(event.data.value);
  else{const error=event.data.error,code=isSafeErrorCode(error?.code)?error.code:"KANBAN_BRIDGE_ERROR";
    const diagnosticId=typeof error?.diagnosticId==="string"&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(error.diagnosticId)?error.diagnosticId:undefined;
    const category=["timeout","cancelled","connection","permission","missing","other"].includes(error?.category)?error.category:undefined;
    const detail=code==="KANBAN_SUBMISSION_REJECTED"&&typeof error?.detail==="string"&&error.detail.trim().length>0&&error.detail.length<=500&&!/[\\u0000-\\u001f\\u007f]/.test(error.detail)?error.detail.trim():undefined;
    entry.reject(describeError((safeErrorMessages[code]||"Kanban bridge request failed.")+(detail?" "+detail:""),code,entry.operation,diagnosticId,category));}
});
if(document.readyState==="loading")window.addEventListener("DOMContentLoaded",ready,{once:true});else ready();
})();</script>`;
}

export function parseKanbanBridgeCall(value: unknown): KanbanBridgeCall {
  if (!isRecord(value)) throw new Error("Kanban bridge request must be an object.");
  if (Object.keys(value).some((key) => !KANBAN_BRIDGE_CALL_FIELDS.has(key))) {
    throw new Error("Kanban bridge request contains unsupported fields.");
  }
  const requestId = readNonEmptyString(value["requestId"], "bridge.requestId");
  const operation = value["operation"];
  if (!isKanbanBridgeOperation(operation)) {
    throw new Error(`Unsupported Kanban bridge operation "${String(operation)}".`);
  }
  const input = value["input"];
  if (!isRecord(input)) throw new Error("Kanban bridge input must be an object.");
  validateKanbanBridgeInput(operation, input);
  return { requestId, operation, input };
}

export function createKanbanBridgeError(reason: unknown): KanbanBridgeError {
  const seen = new Set<unknown>(), causes = [reason];
  while (causes.length && seen.size < 10) {
    const cause = causes.shift();
    if (!isRecord(cause) || seen.has(cause)) continue;
    seen.add(cause);
    const code = cause["code"];
    if (
      typeof code === "string" &&
      Object.prototype.hasOwnProperty.call(KANBAN_BRIDGE_SAFE_ERRORS, code)
    ) {
      const detail = code === "KANBAN_SUBMISSION_REJECTED" ? Object.getOwnPropertyDescriptor(cause, "publicMessage")?.value : undefined;
      return {
        code,
        message: KANBAN_BRIDGE_SAFE_ERRORS[code as keyof typeof KANBAN_BRIDGE_SAFE_ERRORS],
        ...(typeof detail === "string" && detail.trim().length > 0 && detail.length <= 500 && !/[\u0000-\u001f\u007f]/.test(detail) ? { detail: detail.trim() } : {}),
      };
    }
    causes.push(cause["cause"], cause["safeCause"]);
  }
  return {
    code: "KANBAN_BRIDGE_ERROR",
    message: "Kanban bridge request failed.",
  };
}

export function isKanbanJsonValue(value: unknown, seen = new Set<object>()): value is KanbanJsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  const valid = Array.isArray(value)
    ? value.every((item) => isKanbanJsonValue(item, seen))
    : Object.getPrototypeOf(value) === Object.prototype &&
      Object.values(value as Record<string, unknown>).every((item) => isKanbanJsonValue(item, seen));
  seen.delete(value);
  return valid;
}

export function injectKanbanBridge(
  html: string,
  configuration: KanbanInjectedConfiguration,
  nonce: string,
  embedded?: EmbeddedBoardChannel,
  imports?: ProjectImports,
  dependencies = false,
): string {
  const bridge = createKanbanBridgeScript(configuration, nonce, embedded, imports, dependencies);
  const htmlWithNoncedScripts = html.replace(/<script\b([^>]*)>/gi, (tag, attributes: string) => {
    if (/\bsrc\s*=/.test(attributes)) return tag;
    const withoutNonce = attributes.replace(/\s+nonce\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
    return `<script nonce=${JSON.stringify(nonce)}${withoutNonce}>`;
  });
  const headMatch = /<head(?:\s[^>]*)?>/i.exec(htmlWithNoncedScripts);
  if (headMatch?.index !== undefined) {
    const index = headMatch.index + headMatch[0].length;
    return `${htmlWithNoncedScripts.slice(0, index)}${bridge}${htmlWithNoncedScripts.slice(index)}`;
  }
  return `${bridge}${htmlWithNoncedScripts}`;
}

export function createKanbanContentSecurityPolicy(nonce: string): string {
  return [
    "default-src 'self' data: blob:",
    `script-src 'self' 'nonce-${nonce}' 'wasm-unsafe-eval'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' data: blob:",
    "connect-src 'self' data: blob:",
    "object-src 'none'",
    "base-uri 'self'",
  ].join("; ");
}

export function isSafeKanbanAssetPath(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  if (normalized === "" || normalized.startsWith("/") || normalized.includes("\0")) return false;
  const parts = normalized.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return false;
  const lowerParts = parts.map((part) => part.toLowerCase());
  if (lowerParts.some((part) => (
    part.startsWith(".") ||
    part === "node_modules" ||
    part === "package.json" ||
    part === "steamharness.json" ||
    part === "steamharness.release.json" ||
    part === "structure.json" ||
    part === "kanban.json" ||
    part === "configuration.json" ||
    part === "configuration.template.json" ||
    part === "configuration-templates" ||
    part === "package-lock.json" ||
    part === "pnpm-lock.yaml" ||
    part === "yarn.lock" ||
    part === "readme.md"
  ))) return false;
  return true;
}

export function isSafeKanbanPublicAssetPath(
  filePath: string,
  entry: string = KANBAN_ENTRY_FILE,
): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  return normalized === entry || isSafeKanbanAssetPath(normalized);
}

function parseParam(
  value: unknown,
  index: number,
  names: Set<string>,
): KanbanParamDefinition {
  if (!isRecord(value)) throw new Error(`kanban.json params[${index}] must be an object.`);
  const name = readNonEmptyString(value["name"], `params[${index}].name`);
  if (names.has(name)) throw new Error(`kanban.json contains duplicate param name "${name}".`);
  names.add(name);

  const type = value["type"];
  if (!isParamType(type)) throw new Error(`kanban.json params[${index}].type is unsupported.`);
  const control = value["control"];
  if (control !== undefined && !isParamControl(control)) {
    throw new Error(`kanban.json params[${index}].control is unsupported.`);
  }
  const panel = value["panel"];
  if (panel !== undefined && panel !== "main" && panel !== "auxiliary" && panel !== "quick") {
    throw new Error(`kanban.json params[${index}].panel is unsupported.`);
  }
  const options = value["options"];
  if (options !== undefined && !Array.isArray(options)) {
    throw new Error(`kanban.json params[${index}].options must be an array.`);
  }

  return {
    name,
    type,
    ...(readOptionalString(value["flag"]) === undefined ? {} : { flag: readOptionalString(value["flag"]) }),
    ...(readOptionalString(value["shortFlag"]) === undefined ? {} : { shortFlag: readOptionalString(value["shortFlag"]) }),
    ...(typeof value["required"] === "boolean" ? { required: value["required"] } : {}),
    ...(readOptionalString(value["label"]) === undefined ? {} : { label: readOptionalString(value["label"]) }),
    ...(readOptionalString(value["description"]) === undefined ? {} : { description: readOptionalString(value["description"]) }),
    ...(typeof value["defaultValue"] === "string" ? { defaultValue: value["defaultValue"] } : {}),
    ...(typeof value["multiple"] === "boolean" ? { multiple: value["multiple"] } : {}),
    ...(control === undefined ? {} : { control }),
    ...(panel === undefined ? {} : { panel }),
    ...(typeof value["resolveOnInput"] === "boolean" ? { resolveOnInput: value["resolveOnInput"] } : {}),
    ...(options === undefined ? {} : { options: options.map((option, optionIndex) => parseOption(option, index, optionIndex)) }),
    ...(Array.isArray(value["accept"]) && value["accept"].every((item) => typeof item === "string")
      ? { accept: value["accept"] as string[] }
      : {}),
    ...(value["format"] === "json" ? { format: "json" as const } : {}),
  };
}

function validateKanbanBridgeInput(
  operation: KanbanBridgeOperation,
  input: Record<string, unknown>,
): void {
  const allowedFields = new Set(KANBAN_BRIDGE_INPUT_FIELDS[operation]);
  if (Object.keys(input).some((key) => !allowedFields.has(key))) {
    throw new Error(`Kanban bridge ${operation} input contains unsupported fields.`);
  }
  switch (operation) {
    case 'entries.preview':
      if (typeof input.entryId!=='string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(input.entryId)
        || !['bot','workflow','kanban'].includes(String(input.kind)) || !['load','read','check'].includes(String(input.phase))
        || Object.entries(input).some(([,value])=>typeof value!=='string' || !value || value.length>200)) throw new Error('Invalid preview target.');
      return;
    case 'entries.project':
      if (typeof input.alias !== 'string' || typeof input.entryId !== 'string' || !isRecord(input.input) || !isKanbanJsonValue(input)
        || !['bot','workflow','kanban'].includes(String(input.kind))) throw new Error('Invalid project operation.');
      return;
    case 'entries.kanban': validateBoardCall(input); return;
    case "entries.workflow":
      if (!isKanbanJsonValue(input)) throw new Error('Expected JSON Workflow input.');
      validateWorkflowCall(input); return;
    case "entries.list": return;
    case "conversations.list":
      if (typeof input.entryId !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(input.entryId)) throw new Error('Invalid target entry.');
      return;
    case "conversations.openView":
    case "conversations.viewMessage":
    case "conversations.closeView": {
      if (JSON.stringify(input).length > 262_144) throw new Error("Conversation view request is too large.");
      if (!/^[a-zA-Z0-9_-]{1,100}$/.test(readNonEmptyString(input.viewId, "viewId"))) throw new Error("Invalid view identity.");
      if (operation === "conversations.openView") {
        if (input.documentId !== undefined && (typeof input.documentId !== "string" || input.documentId.length > 200)) throw new Error("Invalid view document.");
        if (typeof input.entryId !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(input.entryId)) throw new Error("Invalid target entry.");
        if (readNonEmptyString(input.conversationId, "conversationId").length > 200) throw new Error("Invalid conversation identity.");
        if (input.existingOnly !== undefined && typeof input.existingOnly !== 'boolean') throw new Error('Invalid conversation lookup.');
        if (input.locale !== undefined && input.locale !== "zh-CN" && input.locale !== "en") throw new Error("Invalid view locale.");
        if (input.draft !== undefined && (typeof input.draft !== "string" || input.draft.length > 100_000)) throw new Error("Invalid conversation draft.");
        if (input.ui !== undefined) assertConversationUi(input.ui);
        if (input.submit !== undefined && (!isRecord(input.submit) || Object.keys(input.submit).some(key => !["entryId", "entrypointId", "payload"].includes(key)) || typeof input.submit.entryId !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(input.submit.entryId) || typeof input.submit.entrypointId !== "string" || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,99}$/.test(input.submit.entrypointId) || !isRecord(input.submit.payload) || !isKanbanJsonValue(input.submit.payload))) throw new Error("Invalid Workflow submission adapter.");
      } else if (operation === "conversations.viewMessage" && (!isRecord(input.message) || !isKanbanJsonValue(input.message))) throw new Error("Invalid conversation message.");
      return;
    }
    case "runtime.getLocale":
    case "studio.getLocalAnalysis":
      return;
    case "files.readFile":
      if (!/^(?:wf_[a-f0-9]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.test(readNonEmptyString(input["fileId"], "bridge.input.fileId"))) {
        throw new Error("Kanban file id is invalid.");
      }
      return;
  }
}

function isKanbanBridgeOperation(value: unknown): value is KanbanBridgeOperation {
  if (value === 'entries.project' || value === 'entries.preview') return true;
  return value === 'entries.kanban' || value === 'entries.workflow' || value === 'entries.list' || value === 'conversations.list' || value === 'conversations.openView' || value === 'conversations.viewMessage' || value === 'conversations.closeView' || value === "runtime.getLocale" ||
    value === "studio.getLocalAnalysis" ||
    value === "files.readFile";
}

function parseOption(value: unknown, paramIndex: number, optionIndex: number) {
  if (!isRecord(value)) {
    throw new Error(`kanban.json params[${paramIndex}].options[${optionIndex}] must be an object.`);
  }
  return {
    value: readNonEmptyString(value["value"], `params[${paramIndex}].options[${optionIndex}].value`),
    ...(readOptionalString(value["label"]) === undefined ? {} : { label: readOptionalString(value["label"]) }),
    ...(readOptionalString(value["description"]) === undefined ? {} : { description: readOptionalString(value["description"]) }),
  };
}

function parseInjectedValue(param: ParamDefinition, value: string): unknown {
  if (param.type === "file") {
    try {
      const parsed = JSON.parse(value) as unknown;
      const values = Array.isArray(parsed) ? parsed : [parsed];
      return values
        .map(sanitizeInjectedFileReference)
        .filter((file): file is NonNullable<typeof file> => file !== null);
    } catch {
      return [];
    }
  }
  if (param.control === "checkboxes" || param.multiple) {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
    } catch {
      return [];
    }
  }
  if (param.type === "number") {
    const parsed = Number(value);
    return value.trim() !== "" && Number.isFinite(parsed) ? parsed : null;
  }
  if (param.type === "boolean") return value === "true";
  return value;
}

function sanitizeInjectedFileReference(value: unknown) {
  if (
    !isRecord(value) ||
    typeof value["id"] !== "string" ||
    value["id"].trim() === "" ||
    (value["storage"] !== "local" && value["storage"] !== "server")
  ) {
    return null;
  }
  const mimeType = typeof value["mimeType"] === "string"
    ? value["mimeType"]
    : "application/octet-stream";
  return {
    id: value["id"],
    name: typeof value["name"] === "string" ? value["name"] : value["id"],
    mimeType,
    size: typeof value["size"] === "number" && Number.isFinite(value["size"])
      ? Math.max(0, value["size"])
      : 0,
    kind: value["kind"] === "image" || mimeType.startsWith("image/") ? "image" as const : "file" as const,
    storage: value["storage"],
    ...(typeof value["projectId"] === "string" ? { projectId: value["projectId"] } : {}),
    ...(typeof value["conversationId"] === "string" ? { conversationId: value["conversationId"] } : {}),
    ...(typeof value["createdAt"] === "string" ? { createdAt: value["createdAt"] } : {}),
  };
}

function readNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`kanban.json ${field} must be a non-empty string.`);
  return value.trim();
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function isParamType(value: unknown): value is ParamDefinition["type"] {
  return value === "string" || value === "number" || value === "boolean" || value === "positional" || value === "file";
}

function isParamControl(value: unknown): value is KanbanParamControl {
  return value === "text" || value === "textarea" || value === "radio" || value === "select" || value === "checkboxes";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
