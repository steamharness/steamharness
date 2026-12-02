import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import { settingsThemeCss } from './settings-ui-fixture.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const kernel = './upstream/vscode/src/vs/workbench/browser';

export async function checkLibraryPalette(browser) {
  const bundle = await build({ stdin: { resolveDir: root, contents: `
    import '${kernel}/media/studioLaunchpad.css';
    export { libraryArtwork, storeArtwork } from '${kernel}/studioLaunchpadCards.ts';
    export { projectAvatarDataUrl } from '@steamharness/project-card-metadata/avatar';` },
    bundle: true, outdir: 'out', globalName: 'cards', write: false });
  const page = await browser.newPage();
  try {
    await page.setContent('<main class="studio-launchpad-window"><div id="gallery"></div></main>');
    await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.css')).text });
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.js')).text });
    await page.evaluate(() => {
      const { libraryArtwork, projectAvatarDataUrl, storeArtwork } = window.cards;
      const project = { name: 'Source', uri: 'file:///source', path: '/source', kind: 'folder', projectType: 'bot' };
      const add = (name, node) => { node.id = name; document.querySelector('#gallery').append(node); };
      for (const [name, accentColor] of [['green', '#0c3718'], ['red', '#fdebeb'], ['blue', '#2563eb'], ['gray', '#eeeeee']]) {
        const avatarUrl = projectAvatarDataUrl({ iconBackgroundColor: accentColor }, 'bot');
        add(name, libraryArtwork({ ...project, avatarUrl, artwork: { entries: [avatarUrl], accentColor } }));
        if (name === 'green') add('moved', libraryArtwork({ ...project, uri: 'vscode-remote://host/moved', avatarUrl, artwork: { accentColor } }));
      }
      add('files', libraryArtwork({ ...project, projectType: undefined, artwork: { files: ['report.pdf'] } }));
      add('unknown', libraryArtwork({ ...project, avatarUrl: 'data:image/png;base64,AA==', artwork: { accentColor: 'not a color' } }));
      add('default', libraryArtwork(project));
      add('template', storeArtwork({ id: 'template', name: 'Template', entryTypes: ['bot'] }));
      const cover = projectAvatarDataUrl(undefined, 'workflow');
      add('covered', libraryArtwork(project, Promise.resolve(cover)));
      add('broken-cover', libraryArtwork(project, Promise.resolve('data:image/png;base64,AA==')));
    });
    await page.waitForFunction(() => document.querySelector('#covered .lp-art-stack').hidden && !document.querySelector('#broken-cover .lp-cover'));
    assert.equal(await page.locator('#broken-cover .lp-art-stack').isVisible(), true);
    const backgrounds = [];
    for (const [theme, light] of [['vs', true], ['vs-dark', false], ['hc-light', true], ['hc-black', false]]) {
      const highContrast = theme.startsWith('hc');
      const style = await page.addStyleTag({ content: settingsThemeCss(light ? 'light' : 'dark') +
        (highContrast ? `:root{--vscode-contrastBorder:${light ? '#191919' : '#ffff00'}}` : '') });
      const { colors, minimumOutlineContrast, pattern } = await page.evaluate(theme => {
        document.querySelector('main').className = `studio-launchpad-window ${theme}`;
        // Resolve any browser color notation to rendered sRGB channels, including CSS color-mix().
        const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
        const rgb = css => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data]; };
        const luminance = channels => channels.slice(0, 3).map(c => c / 255).map(c => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4)
          .reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0);
        const colors = {}, ratios = [];
        for (const surface of document.querySelectorAll('.lp-artwork')) {
          const bg = rgb(getComputedStyle(surface).backgroundColor);
          colors[surface.id] = bg;
          const mark = getComputedStyle(surface.querySelector('.lp-art-stack > :first-child'));
          const a = luminance(bg), b = luminance(rgb(mark.outlineColor));
          ratios.push(mark.outlineStyle === 'solid' ? (Math.max(a, b) + .05) / (Math.min(a, b) + .05) : 0);
        }
        return { colors, minimumOutlineContrast: Math.min(...ratios), pattern: getComputedStyle(document.querySelector('#green')).backgroundImage };
      }, theme);
      assert.ok(colors.green[1] > colors.green[0] && colors.green[1] > colors.green[2], `${theme}: dark green tile, green cover`);
      assert.ok(colors.red[0] > colors.red[1] && colors.red[0] > colors.red[2], `${theme}: near-white red tile still has a red cover`);
      assert.ok(colors.blue[2] > colors.blue[0] && colors.blue[2] > colors.blue[1], `${theme}: blue tile, blue cover`);
      assert.equal(colors.green[3], 255);
      assert.deepEqual(colors.green, colors.moved);
      assert.deepEqual(colors.files, colors.gray);
      assert.deepEqual(colors.unknown, colors.files);
      assert.deepEqual(colors.default, colors.template);
      assert.deepEqual(colors.default, colors['broken-cover']);
      assert.ok(minimumOutlineContrast >= 3, `${theme}: outline contrast ${minimumOutlineContrast}`);
      assert.equal(pattern === 'none', highContrast);
      backgrounds.push(colors.green);
      await style.evaluate(el => el.remove());
    }
    assert.notDeepEqual(backgrounds[0], backgrounds[1], 'changing theme updates the same mounted cards');
  } finally { await page.close(); }
}

if (import.meta.main) {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.STUDIO_START_TEST_BROWSER_PATH || undefined });
  try { await checkLibraryPalette(browser); console.log('Library artwork: light, dark and both high-contrast themes passed'); }
  finally { await browser.close(); }
}
