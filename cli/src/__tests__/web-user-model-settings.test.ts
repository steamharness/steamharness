import { expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { hydrateUserSettings, userSettingsJsonReplacer } from '../web/user-settings';
import { conversationModelName, projectWithUserSettings, projectParamArgs, type Project } from '../web/workflow-types';
import type { UserSettings } from 'steamharness';

const settings: UserSettings = { agent: { permissionPolicy: 'workspace', models: [
  { id: 'third', name: 'Custom', model: 'actual', source: 'third-party', apiKind: 'openai-responses', baseUrl: 'https://example.test/v1', apiKey: 'test-only-secret' },
  { id: 'system', name: 'Plan', model: 'subscribed', source: 'system', credentialId: 'plan' },
] } };
it('user model defaults honor system-only policy and remain empty in saved project arguments', () => {
  const project: Project = { entryId: 'main', aggregateName: 'Model', entries: [], defaultEntry: 'main', entryRoot: '', id: 'model', name: 'Model', uri: '', folderPath: '', projectType: 'bot', entrypoints: [],
    agentModelPolicy: { allowThirdParty: false }, fields: [{ name: 'model', type: 'string', flag: '--model', userSetting: { key: 'agent.model', mode: 'default' } }] };
  const configured = projectWithUserSettings(project, settings);
  expect(configured.fields[0].userSettingValue).toBe('system');
  expect(configured.fields[0].userModelSources).toEqual({ system: 'system' });
  expect(configured.fields[0].options).toEqual([{ value: 'system', label: 'Plan', description: 'subscribed' }]);
  expect(projectParamArgs(configured.fields, { model: '' })).toEqual([]);
  expect(projectParamArgs(configured.fields, { model: 'system' })).toEqual(['--model', 'system']);
  expect(projectParamArgs(configured.fields, { model: 'inherit' })).toEqual(['--model', 'inherit']);
  expect(JSON.stringify(configured)).not.toContain('test-only-secret');
  const unrestricted = projectWithUserSettings({ ...project, agentModelPolicy: undefined,
    entrypoints: [{ id: 'secondary', fields: project.fields }] }, settings);
  expect(unrestricted.fields[0].userModelSources).toEqual({ third: 'third-party', system: 'system' });
  expect(unrestricted.entrypoints[0].fields[0].userModelSources).toEqual(unrestricted.fields[0].userModelSources);
  expect(unrestricted.entrypoints[0].fields[0].options).toEqual([
    { value: 'third', label: 'Custom', description: 'actual' }, { value: 'system', label: 'Plan', description: 'subscribed' },
  ]);
  expect(unrestricted.fields[0].userSettingValue).toBe('third');
  expect(conversationModelName({ params: { model: '' } }, unrestricted.fields)).toBe('Custom');
  expect(conversationModelName({ params: { model: 'system' } }, unrestricted.fields)).toBe('Plan');
  expect(project.fields[0].userModelSources).toBeUndefined();
  expect(project.fields[0].options).toBeUndefined();
  expect(JSON.stringify(unrestricted)).not.toContain('apiKey');
  const standalone = projectWithUserSettings(project, { agent: { permissionPolicy: 'auto' } });
  expect(standalone.fields[0].userSetting).toBeUndefined();
  expect(standalone.fields[0].userModelSources).toBeUndefined();
  expect(standalone.fields[0].options).toBeUndefined();
  const emptyStudio = projectWithUserSettings(project, { agent: { permissionPolicy: 'auto', models: [] } });
  expect(emptyStudio.fields[0].userSetting).toEqual(project.fields[0].userSetting);
  expect(emptyStudio.fields[0].userSettingValue).toBe('');
  expect(emptyStudio.fields[0].options).toEqual([]);
});
it('histories, public state and exports omit keys; recovery rehydrates only the same endpoint reference', () => {
  const serialized = JSON.stringify({ agentParameters: { userSettings: settings }, messages: [{ userSettings: settings }] }, userSettingsJsonReplacer);
  expect(serialized).not.toContain('test-only-secret'); expect(serialized).not.toContain('apiKey');
  const restored = JSON.parse(serialized).agentParameters.userSettings;
  expect(restored.agent.models[0].model).toBe('actual');
  expect(hydrateUserSettings(restored, settings)).toEqual(settings);
  expect(() => hydrateUserSettings(restored, { agent: { ...settings.agent, models: [] } })).toThrow(/unavailable/);
  const changed = { agent: { ...settings.agent, models: settings.agent.models!.map(model => ({ ...model, baseUrl: 'https://different.test' })) } };
  expect(() => hydrateUserSettings(restored, changed)).toThrow(/unavailable/);
  expect(settings.agent.models![0]).toHaveProperty('apiKey', 'test-only-secret');
});
it('rehydrates only a matching Studio relay and always uses its current port and token', () => {
  const hash = createHash('sha256').update('https://example.test/v1').digest('hex');
  const relay = (port: number, endpoint = hash, host = '127.0.0.1') => ({ agent: { ...settings.agent, models: [
    { ...settings.agent.models![0], baseUrl: `http://${host}:${port}/custom/third/${endpoint}/v1`, apiKey: `temporary-${port}` },
  ] } });
  const saved = (input: UserSettings) => JSON.parse(JSON.stringify({userSettings:input}, userSettingsJsonReplacer)).userSettings;
  const current = relay(25001);
  expect(hydrateUserSettings(saved(relay(25000)), current)).toEqual(current);
  expect(hydrateUserSettings(relay(25000), current)).toEqual(current);
  expect(hydrateUserSettings(saved(settings), current).agent.models![0]).toEqual(current.agent.models[0]);
  for (const other of [relay(25002,'0'.repeat(64)), relay(25003,hash,'example.test'), settings]) {
    expect(() => hydrateUserSettings(saved(relay(25000)), other)).toThrow(/unavailable/);
  }
});
it('preserves unrelated project output named userSettings without breaking state or history serialization', () => {
  for (const userSettings of [null, 'custom', {}, { agent: null }, { agent: 'custom' }, { agent: { models: [] } },
    { agent: { permissionPolicy: 'custom', models: [] } }, { agent: { permissionPolicy: 'auto', models: 'custom' } }]) {
    const output = { result: { data: { userSettings } } };
    expect(JSON.parse(JSON.stringify(output, userSettingsJsonReplacer))).toEqual(output);
  }
  const extended = { userSettings: { ...settings, metadata: { owner: 'project' } } };
  expect(JSON.parse(JSON.stringify(extended, userSettingsJsonReplacer)).userSettings.metadata).toEqual({ owner: 'project' });
});
