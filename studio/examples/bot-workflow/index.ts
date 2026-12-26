import type { RuntimeApi } from 'steamharness/runtime-api';
declare const steamharness: RuntimeApi;

export const executor = steamharness.defineBot({
  engine: 'llm', name: 'report-assistant',
  tools: [
    {name:'estimate_report',label:'Estimate report',enabled:true,autoApprove:true},
    {name:'generate_report',label:'Generate report',enabled:true,autoApprove:false},
  ],
  async prepareInput(input,context) {
    const reports = context.entries.workflow('analysis');
    const {runs,total} = await reports.list({limit:5});
    const latest = runs[0];
    let summary;
    if (latest && /最新|最近|latest/i.test(input.prompt)) {
      const run = await reports.open(latest.id);
      await context.ui.present(run);
      summary = latest.status === 'success' ? (await run.page()).items : await run.snapshot();
    }
    return {...input,systemPrompt:`Answer in the user's language. Use estimate_report for estimates and generate_report for a new report only when explicitly requested. The native run card opens the exact saved report. Never approve or answer a pending review. Do not claim completion until status is success. History count: ${total}. Latest result: ${JSON.stringify(summary ?? null)}`};
  },
  llm: {
    modelSource:'user-settings',
    createTools(context) {
      return context.entries.workflow('analysis').tools({
        estimate_report:{call:'estimate'},
        generate_report:{start:'generate',present:true,titleFrom:'topic'},
      });
    },
  },
});
