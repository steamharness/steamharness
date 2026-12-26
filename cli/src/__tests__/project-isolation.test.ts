import {expect,it} from 'vitest';
import {dependencyBotState,dependencyConversationVisible,historyText} from '../web/project-isolation';
import {conversationProjection,type AggregateEntryCall} from '../web/entry-conversations';
import type {ConversationSession} from '../web/workflow-types';

const caller={projectId:'source',entryId:'assistant',runId:'parent'};
const access={bindingId:'binding',sourceProjectId:caller.projectId,targetCopy:'this-copy',allow:['ask']};
const session:ConversationSession={id:'session',title:'private title',historyCopy:'this-copy',dependencyBinding:'binding',
  draft:{text:'private draft',attachments:[]},messages:[
    {role:'user',content:'private question'},
    {role:'assistant',content:'private answer',id:'old',status:'success'},
    {role:'assistant',content:'allowed',id:'current',status:'success',botOrigin:{caller,chain:['source']},
      items:[{content:'private attachment'}]},
  ]};
const call:AggregateEntryCall={action:'bot',entryId:'bot',sourceEntryId:caller.entryId,projectId:'target',sourceRunId:caller.runId,
  input:{type:'snapshot',requestId:'current'},actor:{isSystemAdmin:false},dependency:access};

it('excludes IM, IM descendants, unmarked records, different copies and missing or cyclic ownership',()=>{
  const other={...session,dependencyBinding:undefined};
  const extended={...access,allow:['read','readAllHistory']};
  const host={...session,id:'im',origin:'host' as const};
  expect(dependencyConversationVisible(session,[],access)).toBe(true);
  expect(dependencyConversationVisible(other,[],access)).toBe(false);
  expect(dependencyConversationVisible(other,[],extended)).toBe(true);
  for (const blocked of [host,{...session,historyCopy:undefined},{...session,historyCopy:'copy-b'},
    {...session,agentOwnerId:'im'},{...session,agentOwnerId:'unknown'}, {...session,agentOwnerId:session.id},
    {...session,forkSource:{sessionId:'im'}}, {...session,forkSource:{sessionId:'fork'}},
    {...session,messages:[{role:'user',content:'legacy',input:{entrySubmission:{params:{}}}}]} as ConversationSession]) {
    expect(dependencyConversationVisible(blocked,[session,host,{...session,id:'fork',agentOwnerId:'im'}],extended)).toBe(false);
  }
});

it('returns only the current turn to ask-only callers and removes drafts, parameters and attachments from expanded history',()=>{
  const state=conversationProjection('bot',session,1,false,{private:'private parameter'});
  const receipt=dependencyBotState(state,session,call);
  expect(receipt.messages.map(item=>item.content)).toEqual(['allowed']);
  expect(JSON.stringify(receipt)).not.toContain('private');
  for (const invalid of [{...call,sourceRunId:'other'},{...call,sourceEntryId:'other'},{...call,input:{type:'snapshot',requestId:'old'}}]) {
    expect(()=>dependencyBotState(state,session,invalid)).toThrow(/does not belong/);
  }
  const history=dependencyBotState(state,{...session,dependencyBinding:undefined},{...call,dependency:{...access,allow:['read','readAllHistory']}});
  expect(history.readOnly).toBe(true);
  expect(history.messages).toHaveLength(3);
  for(const hidden of ['draft','attachment','parameter']) expect(JSON.stringify(history)).not.toContain('private '+hidden);
});

it('returns plain output only for other runs',()=>{
  const items=historyText([{content:'hello',metadata:{token:'secret'}},{content:{path:'/private'}},{contentType:'image',content:'file-id'}]);
  expect(items).toEqual([{contentType:'text',content:'hello'}]);
});

it('returns the matching turn on stop only when the caller also has receipt access',()=>{
  const state=conversationProjection('bot',session,1,false,{});
  const stop={...call,input:{type:'stop',requestId:'current'},dependency:{...access,allow:['send','stop']}};
  expect(dependencyBotState(state,session,stop).messages.map(item=>item.content)).toEqual(['allowed']);
  for (const restricted of [{...stop,sourceRunId:'other'},{...stop,dependency:{...access,allow:['stop']}}]) {
    expect(dependencyBotState(state,session,restricted).messages).toEqual([]);
  }
});
