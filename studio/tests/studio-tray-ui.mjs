import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transform } from 'esbuild';
import { register } from 'tsx/esm/api';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import { fixture, snapshot, source } from './helpers/studio-tray-fixture.mjs';

// Exercise the real sandbox document and preload, with an isolated substitute for Electron's IPC.
const app = process.argv[2];
const directory = app
  ? pathToFileURL(path.resolve(app, 'out/vs/platform/windows/electron-browser') + path.sep)
  : new URL('electron-browser/', source);
const html = await readFile(new URL('studioTrayPreview.html', directory), 'utf8');
const code = app
  ? await readFile(new URL('preload-studioTrayPreview.js', directory), 'utf8')
  : (
      await transform(await readFile(new URL('preload-studioTrayPreview.ts', directory), 'utf8'), {
        loader: 'ts',
        format: 'cjs',
        target: 'es2024',
        minify: true,
      })
    ).code;
const proof = new URL('../.studio/tray-preview-ui/', import.meta.url);
await mkdir(proof, { recursive: true });
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.STUDIO_START_TEST_BROWSER_PATH || undefined,
});
const now = new Date(2026, 11, 27, 16, 42).getTime();
register();
const { projectAvatarDataUrl } = await import('@steamharness/project-card-metadata/avatar');
const { generatedAvatarUrl } = await import('../../shared/avatar-fallback/index.ts');
const samples = [
  ['chat', '产品讨论组', '林晓：新版本的界面已经确认了', 'Design team', 'Alex: The new layout is ready to review.', 0],
  ['attention', '确认本周报告的数据范围', '周报助手 · 等待输入', 'Confirm the date range', 'Weekly report · Input required', 5],
  ['store', '项目审核通过', '项目看板 · v1.2.0', 'Project approved', 'Project board · v1.2.0', 24],
  ['download', '下载完成', '设计素材库 · 2.4.0', 'Download complete', 'Design library · 2.4.0', 72],
  [
    'success',
    '汇总本月销售数据',
    '数据分析 · 后台任务已完成',
    'Summarize monthly sales',
    'Analytics · Background task completed',
    1440,
  ],
  ['failure', '发布预览', '构建文档 · 运行失败', 'Build preview', 'Publish docs · Run failed', 2900],
];
try {
  for (const platform of ['mac', 'win'])
    for (const language of ['zh-cn', 'en'])
      for (const colorScheme of ['light', 'dark']) {
        const zh = language === 'zh-cn';
        const items = samples.map(([icon, title, detail, enTitle, enDetail, minutes], index) => ({
          icon,
          id: 'notice-' + index,
          title: zh ? title : enTitle,
          detail: zh ? detail : enDetail,
          time: now - minutes * 60_000,
          chatCount: icon === 'chat' ? 3 : undefined,
        }));
        const { tray, icon, panels } = fixture(platform, language);
        tray.setNotifications(snapshot(7, ...items.slice(0, 5)));
        icon.emit('click', {});
        await setImmediate();
        const panel = panels[0];
        const { width, height } = panel.bounds;
        const page = await browser.newPage({ colorScheme, viewport: { width, height }, deviceScaleFactor: 2 });
        const errors = [],
          requests = [];
        page.on('pageerror', (err) => errors.push(err.message));
        page.on('console', (message) => {
          if (message.type() === 'error') errors.push(message.text());
        });
        await page.clock.setFixedTime(new Date(now));
        await page.route('**/*', (route) =>
          route.request().isNavigationRequest()
            ? route.fulfill({ contentType: 'text/html', body: html })
            : route.abort(),
        );
        await page.exposeFunction('recordTrayRequest', (...args) => {
          requests.push(args);
          return true;
        });
        await page.addInitScript({
          content: `window.require = name => {
      if (name !== 'electron') throw new Error('Unexpected preload dependency');
      return { ipcRenderer: {
        on(channel, receive) { if (channel === 'vscode:studioTray:preview') window.receiveTray = state => receive({}, state); },
        invoke: window.recordTrayRequest
      }};
    };\n${code}`,
        });
        await page.goto('http://127.0.0.1:4321/tray');
        const display = async (next) => {
          if (next) tray.setNotifications(next);
          const { width, height } = panel.bounds;
          await page.setViewportSize({ width, height });
          await page.evaluate((state) => window.receiveTray(state), panel.state);
        };
        const sources = [
          generatedAvatarUrl('team'),
          projectAvatarDataUrl({icon:'bot',iconBackgroundColor:'#2563eb'},'bot'),
          undefined,
          undefined,
          projectAvatarDataUrl({icon:'database',iconBackgroundColor:'#0f766e'}),
          projectAvatarDataUrl({icon:'code',iconBackgroundColor:'#7c3aed'}),
        ];
        const avatars = await page.evaluate(async sources => Promise.all(sources.map(async src => {
          if (!src) return;
          const img = new Image();
          img.src = src;
          await img.decode();
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = 72;
          canvas.getContext('2d').drawImage(img, 0, 0, 72, 72);
          return canvas.toDataURL('image/png');
        })), sources);
        items.forEach((item, index) => { item.avatar = avatars[index]; });
        await display(snapshot(7, ...items.slice(0, 5)));
        assert.equal(await page.locator('li img').count(), 3);
        await page.locator('li img').evaluateAll(images => Promise.all(images.map(img => img.decode())));
        assert.ok(await page.locator('[data-icon=success] img + svg').isVisible());
        const stem = [platform, language, colorScheme].join('-');
        const capture = async (suffix = '') =>
          page.screenshot({ path: fileURLToPath(new URL(stem + suffix + '.png', proof)), omitBackground: true });
        const rows = page.locator('li button');
        const list = page.getByRole('list');
        const center = page.locator('#open-center');
        const all = page.locator('#read-all');
        assert.equal(await rows.count(), 5);
        assert.equal(await page.locator('h1 .badge').textContent(), '7');
        assert.equal(await page.locator('li .badge').textContent(), '3');
        assert.deepEqual((await page.locator('time').allTextContents()).slice(0, 2), [
          zh ? '刚刚' : 'Just now',
          '16:37',
        ]);
        assert.equal(await list.evaluate((el) => el.scrollHeight - el.clientHeight), 0, stem);
        await capture();
        await rows.nth(1).focus();
        await page.keyboard.press('ArrowDown');
        assert.equal(await rows.nth(2).evaluate((el) => el === document.activeElement), true);
        await display(snapshot(8, ...items));
        assert.equal(
          await rows.nth(2).evaluate((el) => el === document.activeElement),
          true,
          'focus survives live arrivals',
        );
        await page.keyboard.press('End');
        await page.waitForFunction(() => document.querySelector('ul').scrollTop > 0);
        await display(snapshot(9, ...items));
        assert.equal(await rows.last().evaluate((el) => el === document.activeElement), true);
        await rows.last().click({button:'right'});
        await rows.last().press('Enter');
        await all.click();
        await center.click();
        assert.deepEqual(requests, [
          ['vscode:studioTray:open', 'notice-5', true],
          ['vscode:studioTray:open', 'notice-5'],
          ['vscode:studioTray:readAll'],
          ['vscode:studioTray:center'],
        ]);
        await display({
          ...snapshot(125, {
            ...items[0],
            avatar: 'https://example.invalid/avatar.png',
            title: items[0].title.repeat(30),
            detail: '<img src="x">'.repeat(50),
            chatCount: 125,
          }),
          canMarkRead: false,
        });
        assert.equal(await all.isDisabled(), true);
        assert.equal(await page.locator('img').count(), 0);
        assert.equal(await page.locator('h1 .badge').textContent(), '99+');
        assert.equal(await list.evaluate((el) => el.scrollHeight - el.clientHeight), 0);
        assert.equal(await list.evaluate((el) => el.scrollWidth - el.clientWidth), 0);
        await page.mouse.move(0, 0);
        await capture('-long');
        await display(snapshot(2, { ...items[4], time: now - 60_000 }, { ...items[5], time: now - 180_000 }));
        await page.locator('li img').evaluateAll(images => Promise.all(images.map(img => img.decode())));
        await capture('-runs');
        await display(snapshot(1));
        assert.equal(await rows.count(), 0);
        assert.ok(await page.getByText(panel.state.labels.noPreview).isVisible());
        assert.ok(await center.isEnabled());
        await display(snapshot(3, ...items.slice(1, 4)));
        await page.setViewportSize({ width: 305, height: 248 });
        await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
        assert.ok(
          await page
            .locator('header')
            .evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight),
        );
        await rows.first().focus();
        await page.keyboard.press('End');
        assert.ok(await rows.last().evaluate((el) => getComputedStyle(el).outlineStyle === 'solid'));
        await page.keyboard.press('Home');
        assert.ok(await rows.first().evaluate((el) => el === document.activeElement));
        assert.deepEqual(errors, []);
        await page.close();
        tray.dispose();
        console.log(stem, 'passed');
      }
} finally {
  await browser.close();
}
