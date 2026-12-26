import type { RuntimeApi } from 'steamharness/runtime-api';
declare const steamharness: RuntimeApi;

export const executor = steamharness.defineBot({
  engine:'llm', name:'reviewer',
  tools:[{name:'confirm_wording',label:'Confirm wording',enabled:true,autoApprove:false}],
  prepareInput(input) {
    return {...input,systemPrompt:'You are the copy reviewer. Give one concise edit in the language of the text. Only use confirm_wording if the user explicitly asks to confirm the final wording. Do not publish anything.'};
  },
  llm:{
    modelSource:'user-settings',
    createTools() {
      return [{name:'confirm_wording',label:'Confirm wording',description:'Ask the user to confirm the proposed wording.',
        parameters:{type:'object',properties:{text:{type:'string'}},required:['text'],additionalProperties:false},
        async execute() {return {content:[{type:'text' as const,text:'Wording confirmed.'}],details:{}};},
      }];
    },
  },
});
