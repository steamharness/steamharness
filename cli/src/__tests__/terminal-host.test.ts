import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { resolveHarnessRoot, resolveHarnessVersion } from './harness-source';
import { offlineModel } from './offline-model';

const cli = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
const workflow = (body: string) => `
  const review=steamharness.createUserInputNode({name:'approval',title:'Review',params:[{name:'note',type:'string',required:true}]});
  const job=steamharness.defineProject({name:'job',async run(input,context){${body}}});
  export const executor=steamharness.defineExecutor({projectType:'workflow',defaultEntrypoint:'work',entrypoints:[
    steamharness.defineEntrypoint({id:'work',title:'Work',workflow:job,params:[{name:'mode',flag:'--mode',type:'string',defaultValue:'ok'}],
    createInput:({paramValues})=>({errCode:0,errMessage:'',mode:paramValues.mode})})]});`;
const provider = workflow(`
  if(input.mode==='hold')await steamharness.runNode(review,input,context);
  if(input.mode==='slow')await new Promise(resolve=>setTimeout(resolve,5000));
  if(input.mode==='await')await new Promise(resolve=>setTimeout(resolve,650));
  if(steamharness.getUserSettings().agent.permissionPolicy==='auto')throw new Error('Background approval was automatic');
  if(process.env.STEAMHARNESS_SERVER_TOKEN||input.mode!=='hold' && process.env.CLI_FIXTURE_SENTINEL)throw new Error('Caller environment leaked');
  return {errCode:0,errMessage:'',mode:input.mode,caller:context.entries.caller.entryId};`);

async function fixture() {
  const home = await mkdtemp(path.join(os.tmpdir(), 'terminal-host-'));
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    STEAMHARNESS_CLI_HOST_IDLE_MS: '1800',
    CLI_FIXTURE_SENTINEL: 'not-for-projects',
    STEAMHARNESS_LOCALE: 'en',
  };
  const run = async (...args: string[]) =>
    JSON.parse((await promisify(execFile)(process.execPath, [cli, ...args], { env, timeout: 30_000, windowsHide: true })).stdout);
  async function project(name: string, sources: Record<string, string>, declarations: object = {}) {
    const dir = path.join(home, name);
    await mkdir(path.join(dir, 'node_modules'), { recursive: true });
    await symlink(
      await resolveHarnessRoot(),
      path.join(dir, 'node_modules', 'steamharness'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ type: 'module', name, version: '1.0.0', devDependencies: { steamharness: await resolveHarnessVersion() } }),
    );
    const entries = Object.keys(sources).map((entryId) => ({
      entryId,
      name: entryId,
      type: entryId === 'assistant' ? 'bot' : 'workflow',
      root: '.',
      entry: `${entryId}.ts`,
    }));
    await writeFile(
      path.join(dir, 'steamharness.json'),
      JSON.stringify({ name, id: crypto.randomUUID(), version: '1.0.0', defaultEntry: entries[0]!.entryId, entries, ...declarations }),
    );
    for (const [key, source] of Object.entries(sources)) await writeFile(path.join(dir, `${key}.ts`), source);
    return dir;
  }
  const endpoint = path.join(home, '.steamharness', 'accounts', 'local', 'cli-host', 'endpoint.json');
  const close = async () => {
    await expect
      .poll(
        async () =>
          run('host', 'shutdown').then(
            (value) => !value.running,
            () => false,
          ),
        { timeout: 15_000 },
      )
      .toBe(true);
    await expect
      .poll(
        () =>
          stat(endpoint).then(
            () => false,
            () => true,
          ),
        { timeout: 10_000 },
      )
      .toBe(true);
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  };
  return { env, run, project, close, endpoint };
}

it('continues after process exit, deduplicates concurrent starts, stops, idles and resumes from the journal', async () => {
  const { run, project, close, endpoint } = await fixture();
  try {
    const dir = await project('jobs', { jobs: provider });
    const start = (mode: string) =>
      run('task', 'start', dir, '--entry', 'jobs', '--entrypoint', 'work', '--params', JSON.stringify({ mode }), '--request-id', mode);
    expect(await run('host', 'status')).toEqual({ running: false });
    const [first, second] = await Promise.all([start('slow'), start('slow')]);
    expect(first).toMatchObject({ status: 'running', receipt: second.receipt, id: second.id });
    const status = await run('host', 'status');
    expect(status).toMatchObject({ running: true, busy: true });
    if (process.platform !== 'win32') expect((await stat(endpoint)).mode & 0o777).toBe(0o600);
    const { port } = JSON.parse(await readFile(endpoint, 'utf8'));
    expect((await fetch(`http://127.0.0.1:${port}/invoke`, { method: 'POST', body: '{}' })).status).toBe(403);
    await expect(run('host', 'shutdown')).rejects.toThrow(/busy/);
    await expect(run('task', 'wait', first.receipt, '--timeout', '150')).rejects.toThrow(/timed out/);
    expect(await run('task', 'wait', first.receipt)).toMatchObject({
      status: 'success',
      output: { items: [{ content: { mode: 'slow', caller: 'terminal' } }] },
    });
    await expect.poll(() => run('host', 'status'), { timeout: 9000, interval: 400 }).toEqual({ running: false });
    expect(await run('task', 'result', first.receipt)).toMatchObject({ id: first.id, status: 'success', output: { total: 1 } });
    expect((await run('host', 'status')).pid).not.toEqual(status.pid);
    expect((await start('slow')).id).toEqual(first.id);
    const stopped = await run('task', 'start', dir, '--entry', 'jobs', '--entrypoint', 'work', '--params', '{"mode":"slow"}');
    expect(await run('task', 'stop', stopped.receipt)).toMatchObject({ status: 'aborted' });
    expect(await run('task', 'list', dir)).toHaveLength(2);
  } finally {
    await close();
  }
}, 60_000);

it('returns a pending input without approving and lets the user resume it from standalone CLI Web', async () => {
  const { env, run, project, close } = await fixture();
  try {
    const dir = await project('review', { jobs: provider });
    const { receipt, id } = await run('task', 'start', dir, '--entry', 'jobs', '--entrypoint', 'work', '--params', '{"mode":"hold"}');
    const pending = await run('task', 'wait', receipt);
    expect(pending).toMatchObject({ status: 'waiting_for_input', pendingInput: { title: 'Review' } });
    await run('host', 'shutdown');
    expect(await run('task', 'snapshot', receipt)).toMatchObject({ id, status: 'waiting_for_input' });
    await expect(run('task', 'resume', receipt)).rejects.toThrow();
    const web = spawn(process.execPath, [cli, 'web', dir, '--no-open', '--json'], {
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const exited = once(web, 'exit');
    try {
      const lines = createInterface({ input: web.stdout });
      const { url } = JSON.parse((await lines[Symbol.asyncIterator]().next()).value!);
      const page = new URL(url);
      const result = await fetch(`${page.origin}/entries/jobs/api/message`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${page.hash.slice(9)}` },
        body: JSON.stringify({ type: 'workflow-resume', id, requestId: pending.pendingInput.requestId, values: { note: 'Reviewed' } }),
      });
      expect(result.status, await result.text()).toBe(200);
      await expect.poll(() => run('task', 'snapshot', receipt), { timeout: 12_000 }).toMatchObject({ id, status: 'success' });
    } finally {
      web.kill();
      await exited;
    }
  } finally {
    await close();
  }
}, 60_000);

it('routes Core SDK calls, pins grants and receipts to a binding, and keeps same-project tasks discoverable', async () => {
  const { run, project, close } = await fixture();
  try {
    const access = { entries: { jobs: { type: 'workflow', allow: ['call', 'start', 'stop', 'read', 'readAllHistory'] } } };
    const target = await project('provider', { jobs: provider }, { exports: access });
    const source = await project(
      'consumer',
      {
        main: workflow(`
      const jobs=input.mode==='local'?context.entries.workflow('jobs'):context.entries.project('tools').workflow('jobs');
      const check=await jobs.call('work',{mode:'direct'});
      const child=await jobs.start('work',{mode:input.mode});
      const waited=input.mode==='await'?(await child.wait()).status:undefined;
      return {errCode:0,errMessage:'',id:child.id,called:check.mode,waited};`),
        jobs: provider,
      },
      { imports: { tools: access } },
    );
    const bind = () => run('deps', 'bind', 'tools', target, source, '--yes');
    expect(await run('deps', 'bind', 'tools', target, source)).toMatchObject({ applied: false });
    expect(await run('deps', 'list', source)).toMatchObject([{ status: 'unbound' }]);
    const grant = await bind();
    expect(grant.grant.entries.jobs.allow).not.toContain('readAllHistory');
    await expect(run('deps', 'history', 'tools', 'jobs', 'on', source)).rejects.toThrow();
    await run('deps', 'history', 'tools', 'jobs', 'on', source, '--yes');
    expect((await run('deps', 'list', source))[0].grant.entries.jobs.allow).toContain('readAllHistory');
    await run('deps', 'history', 'tools', 'jobs', 'off', source);
    for (const mode of ['local', 'external', 'await']) {
      const report = await run('json', source, '--mode', mode);
      expect(report.result.data.output.called).toBe('direct');
      const [ticket] = await run('task', 'list', source);
      expect(ticket.alias).toBe(mode === 'local' ? undefined : 'tools');
      if (mode === 'await') expect(report.result.data.output.waited).toBe('success');
      expect(await run('task', 'wait', ticket.receipt)).toMatchObject({
        id: report.result.data.output.id,
        status: 'success',
        output: { items: [{ content: { mode, caller: 'main' } }] },
      });
    }
    const { receipt } = await run('task', 'start', source, '--project', 'tools', '--entry', 'jobs', '--entrypoint', 'work');
    await run('task', 'wait', receipt);
    await run('deps', 'unbind', 'tools', source);
    await expect(run('task', 'snapshot', receipt)).rejects.toThrow(/not bound/);
    await bind();
    await expect(run('task', 'result', receipt)).rejects.toThrow(/changed/);
    expect(await run('task', 'list', source)).toHaveLength(1);
  } finally {
    await close();
  }
}, 60_000);

it('reconnects to the exact Bot turn without requiring a history grant', async () => {
  const { run, project, close } = await fixture();
  const model = await offlineModel('Reviewed');
  try {
    const access = { entries: { assistant: { type: 'bot', allow: ['send', 'stop'] } } };
    const target = await project(
      'assistant',
      {
        assistant: `export const executor=steamharness.defineBot({engine:'agent',memory:{enabled:false},
      agent:{provider:'openai',model:'fixture',apiKind:'openai-completions',apiKey:'offline-fixture',contextWindow:8192,
        baseUrl:${JSON.stringify(model.settings.agent.models[0]!.baseUrl)},paramOptions:{fields:{provider:false,model:false}},tools:[]}});`,
      },
      { exports: access },
    );
    const source = await project('caller', { main: provider }, { imports: { tools: access } });
    await run('deps', 'bind', 'tools', target, source, '--yes');
    const job = await run('task', 'send', source, '--project', 'tools', '--entry', 'assistant', '--text', 'Please review');
    expect(await run('task', 'wait', job.receipt, '--timeout', '15000')).toMatchObject({
      requestId: job.requestId,
      status: 'success',
      text: 'Reviewed',
    });
    await run('host', 'shutdown');
    expect(await run('task', 'result', job.receipt)).toMatchObject({ conversationId: job.conversationId, text: 'Reviewed' });
    expect(await run('task', 'stop', job.receipt)).toMatchObject({ requestId: job.requestId, status: 'success' });
  } finally {
    await close();
    await model.close();
  }
}, 60_000);

it('marks an abandoned native run interrupted without replaying it after a host crash', async () => {
  const { env, run, project, close } = await fixture();
  const child = spawn(process.execPath, [cli, '__local-project-host', 'local'], { env, windowsHide: true, stdio: 'ignore' });
  const exited = once(child, 'exit');
  try {
    await expect.poll(() => run('host', 'status'), { timeout: 8000 }).toMatchObject({ running: true, pid: child.pid });
    const dir = await project('interruption', { jobs: provider });
    const { receipt, id } = await run('task', 'start', dir, '--entry', 'jobs', '--entrypoint', 'work', '--params', '{"mode":"slow"}');
    child.kill('SIGKILL');
    await exited;
    expect(await run('task', 'snapshot', receipt)).toMatchObject({ id, status: 'interrupted' });
    expect(await run('task', 'list', dir)).toHaveLength(1);
  } finally {
    if (!child.killed) child.kill();
    await exited;
    await close();
  }
}, 40_000);

it('invalidates grants on directory replacement even when both project IDs match', async () => {
  const { run, project, close } = await fixture();
  try {
    const access = { entries: { jobs: { type: 'workflow', allow: ['start', 'read'] } } };
    const id = crypto.randomUUID();
    const source = await project('consumer', { main: provider }, { imports: { tools: access } });
    const target = await project('provider', { jobs: provider }, { id, exports: access });
    const copy = await project('copy', { jobs: provider }, { id, exports: access });
    await run('deps', 'bind', 'tools', target, source, '--yes');
    const { receipt } = await run('task', 'start', source, '--project', 'tools', '--entry', 'jobs', '--entrypoint', 'work');
    expect((await run('task', 'wait', receipt)).status).toBe('success');
    await rename(target, target + '-old');
    await rename(copy, target);
    expect(await run('deps', 'list', source)).toMatchObject([{ status: 'unavailable' }]);
    await expect(run('task', 'result', receipt)).rejects.toThrow(/changed/);
    await expect(run('task', 'start', source, '--project', 'tools', '--entry', 'jobs', '--entrypoint', 'work')).rejects.toThrow(/changed/);
  } finally {
    await close();
  }
}, 40_000);
