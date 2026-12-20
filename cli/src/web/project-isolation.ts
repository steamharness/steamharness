import { projectError } from '@steamharness/project-manifest';
import type { BotState } from '@steamharness/kanban-project';
import type { AggregateEntryCall } from './entry-conversations';
import type { ConversationSession, OutputItem } from './workflow-types';

/** An orphan or a cycle cannot establish that a fork is independent of IM. */
export function dependencyConversationVisible(session: ConversationSession, sessions: readonly ConversationSession[],
  dependency: NonNullable<AggregateEntryCall['dependency']>): boolean {
  const owned = session.dependencyBinding === dependency.bindingId;
  if (!owned && !dependency.allow.includes('readAllHistory')) return false;
  const seen = new Set<string>();
  let current: ConversationSession | undefined = session;
  while (current) {
    if (!dependency.targetCopy || current.origin || seen.has(current.id) || current.historyCopy !== dependency.targetCopy
      || current.messages.some(message=>message.role==='user' && message.input?.entrySubmission && !message.input.botOrigin)
      || current.queuedInputs?.some(input=>input.entrySubmission && !input.botOrigin)) return false;
    seen.add(current.id);
    const owner: string | undefined = current.agentOwnerId ?? current.forkSource?.sessionId;
    if (!owner) return true;
    current = sessions.find(item=>item.id === owner);
  }
  return false;
}

/** Do not forward rich cards, attachment references or execution metadata from other runs. */
export function historyText(items: readonly (OutputItem | Record<string,unknown>)[]) {
  return items.flatMap(item=>item && typeof item.content === 'string' && (item.contentType === undefined || item.contentType === 'text' || item.contentType === 'markdown')
    ? [{...(typeof item.title === 'string' && {title:item.title}), contentType:'text', content:item.content}] : []);
}

/** A send receipt is not a history grant. Project the matching assistant answer only. */
export function dependencyBotState(state: BotState, session: ConversationSession, call: AggregateEntryCall): BotState {
  const access = call.dependency!;
  const own = session.dependencyBinding === access.bindingId;
  const read = access.allow.includes('read');
  if (own && read) return state;
  const requestId = call.input.requestId;
  const stopping = call.input.type === 'stop';
  let receipt = typeof requestId === 'string' && (['snapshot','ask','send'].includes(String(call.input.type))
    || stopping && (access.allow.includes('send') || access.allow.includes('ask')));
  if (!read && receipt && typeof requestId === 'string') {
    const matches = (origin?: {caller:{projectId?:string;entryId:string;runId?:string}}) => origin?.caller.projectId === access.sourceProjectId
      && origin.caller.entryId === call.sourceEntryId && origin.caller.runId === call.sourceRunId;
    const submitted = session.messages.some(message=>(message.sessionRequestId ?? message.input?.requestId ?? message.id) === requestId
      && matches(message.botOrigin ?? message.input?.botOrigin))
      || session.queuedInputs?.some(item=>(item.requestId ?? item.id) === requestId && matches(item.botOrigin))
      || matches(session.agentInputs?.[requestId]?.botOrigin);
    // Removing a queued input may have erased its admission. Stop alone never grants a read.
    if (!submitted && !stopping) throw projectError('PROJECT_HISTORY_DENIED');
    if (!submitted) receipt = false;
  }
  const messages = state.messages.filter(item=>read || receipt && item.role === 'assistant' && item.requestId === requestId)
    .map(({id,role,content,status,requestId,pendingInput})=>({id,role,content,status,requestId,...(own && pendingInput && {pendingInput})}));
  const queue = state.queue.filter(item=>own && receipt && item.requestId === requestId).map(item=>({...item,text:'',position:1}));
  return {entryId:state.entryId,conversationId:state.conversationId,revision:state.revision,readOnly:!own || state.readOnly,
    title:read ? state.title : '',pinned:read && state.pinned,running:read && state.running,updatedAt:read ? state.updatedAt : 0,
    params:{},draft:'',messages,queue,queuePaused:queue.length>0 && (state.queuePaused || state.messages.some(item=>!!item.pendingInput)),
    admittedRequestIds:state.admittedRequestIds?.filter(id=>receipt && id===requestId)};
}
