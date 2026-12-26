import { expect, it, vi } from 'vitest';
import { createBoardClients, parseKanbanBridgeCall, validateBoardOperation } from '../index';

const target = {instanceId:'mounted', configurationId:'config'};
const parse = (data: object) => parseKanbanBridgeCall({operation:'entries.kanban', requestId:'bridge', input:{entryId:'tasks', ...data}});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return {promise, resolve};
}

it('only exposes declared operations, selected pages and schema lookup over worker IPC', () => {
  const lookup = {entryId:'tasks',action:'describe',method:'tasks.list'};
  expect(() => validateBoardOperation('tasks',lookup)).not.toThrow();
  expect(() => parse(lookup)).toThrow();
  for (const input of [{...lookup,entryId:'other'},{...lookup,projectId:'other'},{...lookup,actor:{}},{...lookup,params:{}},
    {...lookup,method:'../read'},{...lookup,action:'approve'}, ...['mount','ready','unmount'].map(action => ({entryId:'tasks',action,viewId:crypto.randomUUID()}))]) {
    expect(() => validateBoardOperation('tasks',input)).toThrow();
  }
});

it('separates the business, instance and mount protocols and refuses caller identity', () => {
  const call = {action:'call', method:'tasks.list', params:{filter:['open']}, requestId:'stable'};
  const invoke = {action:'invoke', ...target, method:'focusTask', args:{id:'1'}};
  for (const input of [call,invoke,{action:'instances'},...['mount','ready','unmount'].map(action => ({action,viewId:crypto.randomUUID()}))]) {
    expect(parse(input).input).toEqual({entryId:'tasks',...input});
    for (const key of ['proof','projectId','userId','clientId','chain','url','entrypointId']) expect(() => parse({...input,[key]:'another'})).toThrow();
  }
  for (const input of [{...invoke,instanceId:''},{...invoke,configurationId:undefined},{...invoke,args:[]},
    {...call,params:{value:NaN}},{...call,params:{text:'x'.repeat(65536)}},{...call,method:'../api'},
    {...call,entryId:'../tasks'},{...call,...target},{action:'mount',viewId:'x'},{action:'approve'},{action:'constructor'}]) {
    expect(() => parse(input)).toThrow();
  }
});

it('scopes invocation to the exact mounted document and waits for a single release', async () => {
  const closed = deferred<void>();
  const request = vi.fn(async (operation:string, input:Record<string,unknown>) => {
    expect(operation).toBe('entries.kanban'); parse(input);
    if (input.action === 'mount') return {url:'/views/board',title:'Tasks'};
    if (input.action === 'ready') return target;
    if (input.action === 'unmount') return closed.promise;
    return input;
  });
  const board = createBoardClients(request, () => new Error('invalid')).kanban('tasks');
  await expect(board.call('tasks.list', {}, {requestId:'r'})).resolves.toMatchObject({action:'call',requestId:'r'});
  const root = document.createElement('div');
  const view = await board.mount(root);
  expect(root.querySelector('iframe')?.getAttribute('sandbox')).toBe('allow-scripts');
  await expect(view.invoke('focusTask',{id:'12'})).resolves.toMatchObject({...target,action:'invoke',args:{id:'12'}});
  const first = view.dispose(); expect(view.dispose()).toBe(first);
  expect(root.children.length).toBe(0);
  await expect(view.invoke('focusTask')).rejects.toMatchObject({code:'KANBAN_METHOD_INSTANCE_UNAVAILABLE'});
  closed.resolve(); await first;
  expect(request.mock.calls.filter(([,input]) => input.action === 'unmount')).toHaveLength(1);
});

it('releases late tickets on early unmount and detaches invalidated frames without replaying requests', async () => {
  const pending = deferred<{url:string; title:string}>();
  const request = vi.fn(async (_:string, input:Record<string,unknown>) => input.action === 'mount' ? pending.promise : target);
  const clients = createBoardClients(request, () => new Error('invalid'));
  const board = clients.kanban('tasks'), root = document.createElement('div'), lifetime = new AbortController();
  const result = board.mount(root,{signal:lifetime.signal}); lifetime.abort();
  pending.resolve({url:'/board',title:'Tasks'});
  await expect(result).rejects.toMatchObject({name:'AbortError'});
  expect(request.mock.calls.at(-1)?.[1]).toMatchObject({action:'unmount',viewId:request.mock.calls[0]![1].viewId});
  expect(root.childElementCount).toBe(0);
  const view = await board.mount(root);
  clients.closed(String(request.mock.calls.at(-1)![1].viewId));
  expect(root.childElementCount).toBe(0);
  await expect(view.invoke('selection')).rejects.toMatchObject({code:'KANBAN_METHOD_INSTANCE_UNAVAILABLE'});
  expect(request.mock.calls.at(-1)![1].action).toBe('ready');
});
