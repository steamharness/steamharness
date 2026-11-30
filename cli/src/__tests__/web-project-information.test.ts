// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { initI18n } from '@steamharness/i18n';
import { createDefaultProjectInfo } from '@steamharness/project-info';
import { projectInformation } from '../web/ui/project-information';
import type { Project } from '../web/workflow-types';

const project: Project = {entryId:"main",aggregateName:"Test aggregate",defaultEntry:"main",entryRoot:'/project',entries:[{entryId:"main",name:"Main",type:'bot',root:".",entry:"index.ts"}], id: '448a05e4-6f18-4f62-b99e-413790796f4b', name: 'Display name',
  manifest: { name: 'package-name', version: '1.2.3', description: 'Original description' },
  uri: 'file:///project', folderPath: '/project', projectType: 'bot', fields: [], entrypoints: [] };
afterEach(() => initI18n({ preference: 'zh-CN' }));

const rows = (view: ParentNode) => [...view.querySelectorAll('dt')].map(label => [label.textContent, label.nextElementSibling?.textContent]);

it.each(['en', 'zh-CN'] as const)('shows authored metadata and project entries in %s', language => {
  initI18n({ preference: language });
  const zh = language === 'zh-CN';
  const view = projectInformation({ ...project, distribution: 'source', projectInfo: { ...createDefaultProjectInfo(),
    localizedNames: { en: 'Display name', 'zh-CN': '项目名称' }, declarations: ['multilingual', 'custom'],
    platformSupport: { mode: 'specific', platforms: ['macos', 'linux'] },
  }, entrypoints: [{ id: 'default', title: 'Original entrypoint', fields: [] }], defaultEntrypoint: 'default' });
  expect(view.querySelector('.lp-detail-title')?.textContent).toBe('Test aggregate');
  expect(view.querySelector('.lp-detail-description')?.textContent).toBe('Original description');
  expect(rows(view.querySelector('.lp-detail-facts')!).map(([, value]) => value)).toEqual([
    zh ? '源码' : 'Source', 'Bot', '1.2.3', 'package-name', '/project', project.id,
  ]);
  const [declaration, names, entrypoints] = view.querySelectorAll<HTMLDetailsElement>('details');
  expect(declaration.open).toBe(true);
  expect(rows(declaration).map(([, value]) => value)).toEqual(['macOS, linux', zh ? '多语言, custom' : 'Multiple languages, custom']);
  expect(rows(names)).toEqual([['en', 'Display name'], ['zh-CN', '项目名称']]);
  expect(rows(entrypoints)).toEqual([['Original entrypoint', zh ? 'default（默认）' : 'default (default)']]);
  expect(view.querySelector('[data-entry-id=main] .lp-entry-default')?.textContent).toBe(zh ? '默认入口' : 'Default');
  expect(view.querySelector('button, .lp-project-usage')).toBeNull();
});

it('shows the assistant working directory and supplies useful fallbacks for optional display metadata', () => {
  initI18n({ preference: 'en' });
  const view = projectInformation({ ...project, manifest: undefined, assistant: { workdir: '/opened-folder', roots: [] } });
  expect(rows(view)).toEqual(expect.arrayContaining([
    ['Default name', project.name], ['Project version', 'Not declared'], ['Working directory', '/opened-folder'], ['Declarations', 'Not declared'],
  ]));
});

it('uses the same format, window status, and location labels as the Studio library without inventing declarations', () => {
  initI18n({ preference: 'zh-CN' });
  const view = projectInformation({ ...project, distribution: 'release' }, { studio: true });
  expect(rows(view)).toEqual([
    ['项目形式', '发行版 · Steam'], ['项目类型', 'Bot'], ['项目版本', '1.2.3'],
    ['窗口状态', '已打开'], ['位置', '/project'], ['项目 ID', project.id],
  ]);
  expect(view.querySelector('.lp-detail-disclosure')).toBeNull();
});

it.each(['en', 'zh-CN'] as const)('shows registry versions and copyable vendor hashes in the same overview in %s', async language => {
  initI18n({ preference: language });
  const zh = language === 'zh-CN', sha256 = 'a3'.repeat(32);
  const view = projectInformation(project, { readRuntimeDependencies: async () => [
    { name: 'steamharness', source: 'npm', installed: '0.2.9', requested: '^0.2.0' },
    { name: '@steamharness/cli', source: 'vendor', installed: '0.2.8', matches: false, archive: { version: '0.2.9', sha256 } },
  ] });
  const details = view.querySelector('.lp-detail-runtime')!;
  expect(details.querySelector('h4')?.textContent).toBe(zh ? '运行依赖' : 'Runtime dependencies');
  expect(details.querySelector('[role=status]')?.textContent).toBe(zh ? '正在读取依赖…' : 'Reading dependencies…');
  await expect.poll(() => rows(details)).toEqual([
    ['steamharness', '0.2.9'],
    ['@steamharness/cli', (zh ? '0.2.9 · Studio 自带 · 已安装版本不一致: 0.2.8归档 SHA-256: '
      : '0.2.9 · Studio bundle · Installed version differs: 0.2.8Archive SHA-256: ') + sha256],
  ]);
  expect(details.querySelector('.lp-detail-runtime-hash code')?.textContent).toBe(sha256);
});

it.each(['en', 'zh-CN'] as const)('marks the shared assistant runtime as installed in %s', async language => {
  initI18n({ preference: language });
  const view = projectInformation({ ...project, distribution: 'release' }, { studio: true, readRuntimeDependencies: async () => [
    { name: 'steamharness', source: 'npm', requested: '0.2.10', installed: '0.2.10', linked: true },
    { name: '@steamharness/cli', source: 'npm', requested: '0.2.10', installed: '0.2.10', linked: true },
  ] });
  const value = language === 'zh-CN' ? '0.2.10 · 链接安装' : '0.2.10 · Linked installation';
  await expect.poll(() => rows(view.querySelector('.lp-detail-runtime')!)).toEqual([['steamharness', value], ['@steamharness/cli', value]]);
});
