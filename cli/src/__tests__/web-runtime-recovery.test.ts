import { afterEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { testDataDirectory } from './test-data-directory';
import { agentResumeRecoveryFailure, createWebRuntime } from '../web/runtime';
import type { Project } from '../web/workflow-types';

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn }));

afterEach(() => { spawn.mockReset(); vi.useRealTimers(); });

it.each([true,false])('uses the actual worker outcome when the last entry reply hits a closed pipe (success: %s)',async success => {
  const child = Object.assign(new EventEmitter(), {
    stdin:new PassThrough(), stdout:new PassThrough(), stderr:new PassThrough(), connected:true, kill:vi.fn(),
    send:vi.fn((_message:unknown, callback?: (error:Error)=>void) => {
      const error = Object.assign(new Error('write EPIPE'),{code:'EPIPE'});
      if (callback) callback(error); else child.emit('error',error);
      if (success) child.stdout.write('__STEAMHARNESS_WEB__{"kind":"result","value":{"status":"success"}}\n');
      child.connected = false; child.emit('close',success ? 0 : 1,null);
    }),
  });
  spawn.mockReturnValue(child);
  child.stdin.once('finish',() => child.emit('message',{type:'entry-runtime',id:'last',call:{entryId:'tasks',action:'kanban',
    input:{entryId:'tasks',action:'instances'}}}));
  const runtime = createWebRuntime(process.cwd(),testDataDirectory(process.cwd(),'entry-exit'),()=>undefined,{
    entryId:'summary',entryRuntime:async()=>[],
  });
  try {
    const project = {id:randomUUID(),entryId:'summary',projectType:'workflow'} as Project;
    const run = runtime.run({project,conversationId:'session',runId:'parent',args:[],allowEntryCalls:true},vi.fn());
    if (success) await expect(run).resolves.toMatchObject({status:'success'});
    else await expect(run).rejects.toMatchObject({code:'STEAMHARNESS_WORKER_INTERRUPTED'});
    expect(child.send.mock.calls[0]?.[0]).toEqual({type:'entry-runtime-result',id:'last',value:[]});
    expect(child.send).toHaveBeenCalledOnce();
  } finally { runtime.dispose(); }
});

function conflictWorker() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    connected: true, kill: vi.fn(), send: vi.fn(),
  });
  child.stdin.once('finish', () => queueMicrotask(() => {
    child.stdout.write(`__STEAMHARNESS_WEB__${JSON.stringify({ kind: 'error', error: 'Storage owner is shutting down', metadata: { agentFailure: 'owner_conflict' } })}\n`);
    child.connected = false; child.emit('close', 1, null);
  }));
  return child;
}

function leaseLostWorker() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    connected: true, kill: vi.fn(), send: vi.fn(),
  });
  child.stdin.once('finish', () => queueMicrotask(() => {
    child.stdout.write(`__STEAMHARNESS_WEB__${JSON.stringify({ kind: 'error', error: 'The local execution owner was released.', code: 'RUNTIME_STORAGE_LEASE_LOST' })}\n`);
    child.connected = false; child.emit('close', 1, null);
  }));
  return child;
}

it.each(['cancel', 'dispose'] as const)('does not restart a recovering worker when %s occurs between ownership retries', async action => {
  spawn.mockImplementation(conflictWorker);
  const runtime = createWebRuntime(process.cwd(), testDataDirectory(process.cwd(), 'recovery'), () => undefined);
  const run = runtime.run({ project: { id: randomUUID(), entryId: 'main' } as Project, conversationId: 'session', runId: 'run', args: [], resumeAgent: true }, vi.fn());
  const rejected = expect(run).rejects.toThrow();
  // Let the conflict settle; the next worker is waiting on the retry delay.
  await new Promise(resolve => setImmediate(resolve));
  expect(spawn).toHaveBeenCalledOnce();
  if (action === 'cancel') runtime.cancel('run'); else runtime.dispose();
  await rejected;
  expect(spawn).toHaveBeenCalledOnce();
  runtime.dispose();
});

it('does not retry ownership conflicts for a new input', async () => {
  spawn.mockImplementation(conflictWorker);
  const runtime = createWebRuntime(process.cwd(), testDataDirectory(process.cwd(), 'recovery'), () => undefined);
  await expect(runtime.run({ project: { id: randomUUID(), entryId: 'main' } as Project, conversationId: 'session', runId: 'new', args: [] }, vi.fn())).rejects.toThrow('Storage owner');
  expect(spawn).toHaveBeenCalledOnce();
  runtime.dispose();
});

it('retries a resumed worker after a local lease is lost during handoff', async () => {
  spawn.mockImplementation(leaseLostWorker);
  const runtime = createWebRuntime(process.cwd(), testDataDirectory(process.cwd(), 'recovery'), () => undefined);
  const run = runtime.run({ project: { id: randomUUID(), entryId: 'main' } as Project, conversationId: 'session', runId: 'run', args: [], resumeAgent: true }, vi.fn());
  await new Promise(resolve => setTimeout(resolve, 650));
  expect(spawn).toHaveBeenCalledTimes(2);
  runtime.cancel('run'); await expect(run).rejects.toThrow();
  runtime.dispose();
});

it.skipIf(process.platform !== 'win32')('Studio inspection preserves the long project path while starting the worker in a shorter directory', async () => {
  spawn.mockImplementation(conflictWorker);
  const folder = path.resolve('workspace');
  const project = path.join(folder, 'a'.repeat(150), 'b'.repeat(150));
  const runtime = createWebRuntime(project, testDataDirectory(process.cwd(), 'long-project'), () => undefined, { hostKind: 'studio' });
  try {
    await expect(runtime.inspect([project])).rejects.toThrow('Storage owner');
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0][2]).toMatchObject({
      cwd: path.dirname(project),
      env: { STEAMHARNESS_PROJECT_WORKDIR: project },
    });
  } finally { runtime.dispose(); }
});

it('recognizes a released local lease as a recoverable resumed-agent handoff failure', () => {
  expect(agentResumeRecoveryFailure({ code: 'RUNTIME_STORAGE_LEASE_LOST' })).toBe(true);
  expect(agentResumeRecoveryFailure({ error: { metadata: { code: 'RUNTIME_STORAGE_LEASE_LOST' } } })).toBe(true);
  expect(agentResumeRecoveryFailure({ message: 'The local execution owner was released.' })).toBe(false);
  expect(agentResumeRecoveryFailure({ code: 'MODEL_REQUEST_FAILED' })).toBe(false);
});
