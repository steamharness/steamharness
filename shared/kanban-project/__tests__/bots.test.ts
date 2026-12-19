import {expect,it} from 'vitest';
import {botTurn,validateBotOperation,type BotState} from '../bots';

it('restricts the Bot worker protocol to scoped session commands',()=>{
  const sessionId = crypto.randomUUID(), requestId = crypto.randomUUID();
  const send = {type:'send',sessionId,requestId,mode:'followUp',params:{model:'local'},text:'Review'};
  for (const input of [send,{...send,type:'ask'},{type:'list'},{type:'snapshot',sessionId},{type:'stop',sessionId,requestId},
    {type:'session-action',action:'pin',id:sessionId,sessionId,pinned:true},{type:'queue-reorder',sessionId,ids:[requestId]}]) {
    expect(()=>validateBotOperation(input)).not.toThrow();
  }
  for (const input of [{...send,sessionId:'../other'},{...send,requestId:'bad'},{...send,text:' '},{...send,mode:'other'},
    {...send,params:{permissionPolicy:'auto'}},{...send,attachments:[]},{...send,actor:{}},{...send,botChain:[]},
    {type:'session-action',sessionId,id:requestId,action:'delete'},{type:'list',projectId:'other'},
    ...['resume','tool-policy','resolveInput','view-mount','command','agent-command','bot-credential-input','bot-settings'].map(type=>({type,sessionId}))]) {
    expect(()=>validateBotOperation(input)).toThrow(/Invalid Bot/);
  }
});

it('matches an exact reply and returns control for a queue blocked by user input',()=>{
  const state:BotState={entryId:'helper',conversationId:'one',title:'Review',running:true,updatedAt:1,readOnly:false,revision:1,
    pinned:false,draft:'',params:{},queuePaused:false,queue:[{id:'task',requestId:'next',text:'next',position:1}],messages:[
      {role:'user',id:'user',requestId:'one',content:'question'},
      {role:'assistant',id:'reply',requestId:'one',content:'answer',status:'success'},
      {role:'assistant',id:'two',requestId:'two',content:'',pendingInput:{requestId:'gate',title:'Review'}},
    ]};
  expect(botTurn(state,'one')).toMatchObject({text:'answer',status:'success',messageId:'reply'});
  expect(botTurn(state,'next')).toMatchObject({status:'waiting_for_input',pendingInput:{requestId:'gate'}});
  expect(botTurn(state,'two').status).toBe('waiting_for_input');
  state.messages.pop();expect(botTurn(state,'next').status).toBe('queued');
  state.queuePaused=true;expect(botTurn(state,'next').status).toBe('paused');
  state.admittedRequestIds=['accepted'];
  expect(botTurn(state,'accepted').status).toBe('running');
  expect(botTurn(state,'next').status).toBe('paused');
  expect(botTurn(state,'unknown').status).toBe('missing');
});
