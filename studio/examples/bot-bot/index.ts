import type { RuntimeApi } from 'steamharness/runtime-api';
declare const steamharness: RuntimeApi;

export const executor = steamharness.defineBot({
  engine: 'llm', name: 'writing-assistant',
  tools: [
    {name:'ask_reviewer',label:'Ask reviewer',enabled:true,autoApprove:true},
    {name:'continue_review',label:'Continue review',enabled:true,autoApprove:true},
    {name:'send_review',label:'Send for background review',enabled:true,autoApprove:false},
  ],
  prepareInput(input,context) {
    const conversationId = context.conversation.conversationId;
    return {...input,systemPrompt:`Answer in the user's language. Use ask_reviewer for independent feedback, continue_review for an ongoing review, and send_review only for explicit background requests. Send only the requested text. A receipt is not completion. If waiting_for_input, direct the user to the reviewer card. Never decide a pending approval. Current writing thread: ${conversationId}.`};
  },
  llm: {
    modelSource:'user-settings',
    createTools(context) {
      return context.entries.bot('reviewer').tools({
        ask_reviewer:{action:'ask',description:'Ask for an independent review of this text.',present:true},
        continue_review:{action:'ask',description:'Continue reviewing drafts in this writing thread.',conversationId:`draft-${context.conversation.conversationId}`,present:true},
        send_review:{action:'send',description:'Submit a separate review in the background.',present:true},
      });
    },
  },
});
