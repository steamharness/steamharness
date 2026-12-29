import { afterEach, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import path from 'node:path';
import os from 'node:os';
import { startWebServer } from '../web/server';
import { main } from '../web';

vi.mock('../web/server', () => ({ startWebServer: vi.fn() }));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it('processes logout and close while an earlier host authentication is pending', async () => {
  vi.stubEnv('STEAMHARNESS_WEB_HOST', 'studio');
  const hostDetached = vi.fn();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const setHostConnection = vi.fn(async (connection?: { serverUrl: string; accessToken: string }) => { if (connection) { await pending; } });
  const close = vi.fn(async () => {});
  const setHostResourceProjects = vi.fn();
  const setHostUserSettings = vi.fn();
  const setHostWebApps = vi.fn(async () => {});
  const resourceProjects = [path.join(os.tmpdir(), 'aggregate')];
  const connection = { serverUrl: 'https://steamharness.test', accessToken: 'host-test-token' };
  const systemAiConnection = { serverUrl: 'https://ai.test', accessToken: 'ai-test-token' };
  vi.mocked(startWebServer).mockResolvedValue({
    url: `http://127.0.0.1:3000/#session=${'a'.repeat(64)}`,
    manifest:{entries:[],defaultEntry:'main'}, project: { id: 'host-test', name: 'Host test', projectType: 'bot', runtime: { harnessVersion: 'test', harnessPath: 'test' } },
    restrictedConfigurationEntries: ['chat'],
    setHostConnection, setHostResourceProjects, setHostUserSettings, setHostWebApps, hostDetached, close,
  } as unknown as Awaited<ReturnType<typeof startWebServer>>);
  const input = Readable.from([
    JSON.stringify({ type: 'configure', surface: 'editor', connection, systemAiConnection, userSettings: { agent: { permissionPolicy: 'auto' } } }),
    JSON.stringify({ type: 'auth', connection, systemAiConnection: { ...systemAiConnection, accessToken: 'rotated-ai-token' } }),
    JSON.stringify({ type: 'studio-detached' }),
    JSON.stringify({ type: 'auth', connection: null }),
    JSON.stringify({ type: 'resource-projects', resourceProjects }),
    JSON.stringify({ type: 'resource-projects', resourceProjects: [] }),
    JSON.stringify({ type: 'user-settings', userSettings: { agent: { permissionPolicy: 'read-only' } } }),
    JSON.stringify({ type: 'close' }),
  ].map(line => `${line}\n`));
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(input as unknown as typeof process.stdin);
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    expect(await main(['--host-stdio', '--json', '--no-open'])).toBe(0);
    expect(JSON.parse(output.mock.calls[0][0]).studioDetachProtocolVersion).toBe(1);
    expect(JSON.parse(output.mock.calls[0][0]).studioProjectWorkbenchVersion).toBe(1);
    expect(JSON.parse(output.mock.calls[0][0]).studioKanbanLaunchVersion).toBe(1);
    expect(JSON.parse(output.mock.calls[0][0]).studioProjectWorkbenchNewRun).toBe(true);
    expect(JSON.parse(output.mock.calls[0][0]).projectAuthorizationProtocolVersion).toBe(1);
    expect(JSON.parse(output.mock.calls[0][0])).toMatchObject({ accountProtocolVersion: 1, entriesProtocolVersion: 1, systemAiConnectionProtocolVersion: 2, restrictedConfigurationEntries: ['chat'], userSettingsProtocolVersion: 1, webAppProtocolVersion: 1, studioPreviewProtocolVersion: 1 });
    expect(vi.mocked(startWebServer).mock.calls[0][0].host?.userSettings).toEqual({ agent: { permissionPolicy: 'auto' } });
    expect(vi.mocked(startWebServer).mock.calls[0][0].host).toMatchObject({ connection, systemAiConnection });
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(hostDetached).toHaveBeenCalledOnce();
    expect(setHostConnection).toHaveBeenNthCalledWith(1, connection, { ...systemAiConnection, accessToken: 'rotated-ai-token' });
    expect(setHostConnection).toHaveBeenNthCalledWith(2, undefined, undefined);
    expect(setHostWebApps).not.toHaveBeenCalled();
    expect(setHostResourceProjects).toHaveBeenNthCalledWith(1, resourceProjects);
    expect(setHostResourceProjects).toHaveBeenNthCalledWith(2, []);
    expect(setHostUserSettings).toHaveBeenCalledWith({ agent: { permissionPolicy: 'read-only' } });
  } finally { finish(); await pending; }
});
