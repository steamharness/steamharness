import type { RuntimeApi } from 'steamharness/runtime-api';
declare const steamharness: RuntimeApi;

export const executor = steamharness.defineBot({
  engine:'llm', name:'copy-editor',
  tools:[{name:'confirm_copy',label:'Confirm final copy',enabled:true,autoApprove:false}],
  prepareInput(input) {
    return {...input,systemPrompt:'Edit the submitted copy in its original language. Give one specific suggestion. If the user explicitly requests final confirmation, call confirm_copy with the proposed text and wait for the decision. Do not publish or send anything.'};
  },
  llm:{
    modelSource:'user-settings',
    createTools() {
      return [{name:'confirm_copy',label:'Confirm final copy',description:'Ask the user to confirm the final wording.',
        parameters:{type:'object',properties:{text:{type:'string'}},required:['text'],additionalProperties:false},
        async execute(){return {content:[{type:'text' as const,text:'Copy confirmed.'}],details:{}};},
      }];
    },
  },
});
