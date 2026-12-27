import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import { settingsThemeCss } from './settings-ui-fixture.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const kernel = './upstream/vscode/src/vs/workbench/browser';

async function checkFolderCoverSize(page) {
  await page.evaluate(async () => {
    const main = document.querySelector('main');
    main.className = 'monaco-workbench studio-launchpad-window';
    main.innerHTML = '<div class="studio-launchpad"><div class="lp-panels" style="grid-row:3"></div></div>';
    const library = new window.cards.LaunchpadLibrary(en => en, { inWorkbench: p => !p.uri.endsWith('-other'), hoverService: { setupDelayedHover: () => ({ dispose() {} }) } });
    main.querySelector('.lp-panels').append(library.element);
    const folder = { uri: 'file:///image', path: '/image', name: 'image', kind: 'folder', artwork: { files: [] } };
    const rows = [folder, { ...folder, name: 'Bot', uri: 'file:///bot', projectType: 'bot' },
      { ...folder, name: 'files', uri: 'file:///files', artwork: { files: ['report.pdf'] } }];
    library.update([...rows, ...rows.map(p => ({...p, uri:p.uri+'-other'}))], [], true, '');
    await document.fonts.load('16px codicon');
  });
  for (const width of [1100, 390]) {
    await page.setViewportSize({ width, height: 700 });
    for (const group of ['recent', 'all']) {
      const sizes = await page.locator(`.lp-${group} .lp-library-grid`).evaluate(grid => {
        const glyphSize = node => parseFloat(getComputedStyle(node, '::before').fontSize);
        return { folder: glyphSize(grid.querySelector('.lp-art-stack > .codicon-folder')),
          tile: grid.querySelector('.lp-art-stack > img').getBoundingClientRect().width,
          sheetIcon: glyphSize(grid.querySelector('.lp-art-file .codicon-file')) };
      });
      assert.ok(sizes.tile >= 23 && Math.abs(sizes.folder - sizes.tile) < 1,
        `${group} at ${width}px: folder glyph ${sizes.folder}px should fill the ${sizes.tile}px project tile`);
      assert.equal(sizes.sheetIcon, 16, 'icons printed on document thumbnails keep their normal size');
    }
    assert.equal(await page.locator('.lp-index-row > .codicon-folder').first().evaluate(node => getComputedStyle(node, '::before').fontSize), '16px');
  }
}

async function checkPublishedIdentity(page) {
  await page.addStyleTag({ content: 'html,body,main { margin:0; width:100%; height:100%; } main { position:relative; } .lp-panels { display:block; } .lp-panels > .lp-library { height:100%; }' });
  await page.evaluate(() => {
    const main = document.querySelector('main');
    main.innerHTML = '<div class="studio-launchpad"><div class="lp-panels" style="grid-row:3"></div></div>';
    const avatar = window.cards.projectAvatarDataUrl({ icon: 'database', iconBackgroundColor: '#336699' }, 'bot');
    const row = { uri:'file:///demo', path:'/demo', kind:'folder', name:'Scanned bot', projectId:'demo', projectType:'bot', lastOpened:1 };
    const library = new window.cards.LaunchpadLibrary(en => en, {inWorkbench:p=>p.projectId==='demo' && !p.builtin,hoverService:{setupDelayedHover:()=>({dispose(){}})},
      readPublished: async ids => Object.fromEntries(ids.filter(id => id === 'demo').map(id => [id,{ name:'Published bot',developerName:'river_dev',avatarUrl:avatar,accentColor:'#336699',backgroundColor:'#f1e7dd' }])) });
    window.backToGroup = () => library.back();
    main.querySelector('.lp-panels').append(library.element);
    library.update([
      { ...row, distribution: 'source' },
      { ...row, uri: 'file:///installed/demo', path: '/installed/demo', version: '1.0.0', distribution: 'download', storeImported: true, entryTypes: ['bot','workflow','kanban'] },
      { ...row, projectId: 'other', uri: 'file:///other', name: 'Long project name '.repeat(10), path: '/projects/' + 'folder/'.repeat(60) + 'destination', missing: true },
    ], [], true, 'account', undefined, [{ ...row, name: 'Built-in assistant', uri: 'file:///builtin', builtin: true }]);
  });
  await page.waitForFunction(() => document.querySelector('.lp-recent .lp-library-card .lp-project-name')?.textContent === 'Published bot');
  const card = page.locator('.lp-recent .lp-library-card').first();
  assert.equal(await card.locator('.lp-card-developer').innerText(), 'Developer river_dev');
  assert.equal(await page.locator('.lp-builtins .lp-card-developer').count(), 0);
  const badge = card.getByRole('img', { name: 'Listed in Store' });
  assert.equal(await badge.innerText(), '');
  assert.equal(await badge.getAttribute('title'), 'Listed in Store');
  assert.equal(await badge.locator('.lp-store-glyph:visible').count(), 1);
  assert.equal(await card.locator('.lp-project-name').evaluate(el => getComputedStyle(el).fontWeight), '600');
  assert.equal(await card.locator('.sh-project-art').evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(241, 231, 221)');
  const geometry = nodes => nodes.map(node => node.getBoundingClientRect().height);
  const cards = page.locator('.lp-library-grid .lp-library-card');
  const long = page.locator('.lp-all .lp-library-card');
  assert.equal(await cards.count(), 4, 'membership does not duplicate any project');
  assert.equal(await long.locator('.lp-variant-location').innerText(), '…/folder/destination');
  assert.equal(await cards.nth(1).locator('.lp-purpose').innerText(), 'Bot + Workflow + Kanban');
  for (const width of [1440, 1040, 821, 760, 600, 480, 375, 320]) {
    await page.setViewportSize({ width, height: 700 });
    const widths = await cards.evaluateAll(nodes => nodes.map(card => card.getBoundingClientRect().width));
    assert.ok(widths.every(actual => Math.abs(actual - widths[0]) < 1), `Card widths at ${width}px: ${widths}`);
    for (const list of [false, true]) {
      const overflow = await page.locator('.lp-shelf, .lp-library-grid, .lp-library-card, .lp-library-card :is(.lp-project-name,.lp-card-tags,.lp-edition,.lp-purpose,.lp-card-version,.lp-full-path)').evaluateAll(nodes =>
        nodes.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className));
      assert.deepEqual(overflow, [], `project text and controls fit at ${width}px in ${list ? 'list' : 'card'} view`);
      if (list) {
        assert.equal(await long.locator('.lp-full-path').innerText(), await long.getAttribute('title'));
        assert.equal(await cards.nth(1).locator('.lp-full-path').innerText(), '/installed/demo');
      }
      await page.locator('.lp-library-views button').nth(list ? 0 : 1).click();
    }
  }
  const [first, second] = await page.locator('.lp-recent .lp-library-item').evaluateAll(items => items.map(item => item.getBoundingClientRect().top));
  assert.ok(second > first, 'workbench projects wrap instead of scrolling sideways');
  await page.setViewportSize({ width: 1040, height: 700 });
  const standardWidth = (await card.boundingBox()).width;
  await page.locator('.lp-library-name .lp-tool').click();
  const toggle = page.locator('.lp-variants-toggle');
  await toggle.click();
  await page.locator('.lp-library-name .lp-tool').click();
  assert.equal((await toggle.boundingBox()).height, 29);
  assert.equal(await toggle.locator('.lp-project-name').evaluate(el => getComputedStyle(el).fontWeight), '400');
  const children = page.locator('.lp-index-children .lp-index-row');
  assert.deepEqual(await children.evaluateAll(geometry), [29, 29]);
  assert.deepEqual(await children.locator('.lp-edition').allTextContents(), ['Development source', 'Store import · source']);
  assert.equal(await toggle.locator(':scope > img').count(), 1);
  assert.equal(await children.locator(':scope > .codicon').count(), 2);
  assert.equal(await page.locator('.lp-group .lp-library-card').first().locator('.lp-art-stack img').count(), 1);
  assert.equal(await toggle.locator('.lp-project-name').innerText(), 'Published bot');
  assert.equal(await page.locator('.lp-group .lp-library-card').count(), 2);
  await page.keyboard.press('Escape');
  const filters = page.getByRole('group', { name: 'Filter this group' });
  assert.equal(await page.getByRole('button', { name: 'Plain folders', exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Back to library' }).count(), 0);
  const imported = filters.getByRole('button', { name: 'Store import · source' });
  await imported.focus(); await imported.press('Enter');
  assert.equal(await imported.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('.lp-group .lp-library-card').count(), 1);
  const copy = page.locator('[data-key="group:file:///installed/demo"]');
  assert.ok(Math.abs((await copy.boundingBox()).width - standardWidth) < 1);
  await copy.focus();
  await page.keyboard.press("Enter");
  assert.equal(await page.locator('.lp-detail-title').getAttribute('data-key'), 'detail:file:///installed/demo');
  assert.equal(await page.locator('.lp-project-details .lp-detail-title').innerText(), 'Published bot');
  assert.equal(await page.locator('.lp-detail-title').evaluate(el => getComputedStyle(el).fontWeight), '400');
  assert.equal(await page.locator('.lp-detail-head .lp-published-badge').count(), 0);
  assert.equal(await page.locator('.lp-detail-listing').innerText(), 'Listed in Store');
  assert.equal(await page.locator('.lp-detail-facts dt').filter({ hasText: /^Developer$/ }).locator('..').locator('dd').innerText(), 'river_dev');
  await page.evaluate(() => window.backToGroup());
  assert.equal(await imported.getAttribute('aria-pressed'), 'true');
  await filters.getByRole('button', { name: 'All', exact: true }).click();
  assert.equal(await page.locator('.lp-group .lp-library-card').count(), 2);
}

export async function checkLibraryPalette(browser) {
  const bundle = await build({ stdin: { resolveDir: root, contents: `
    import '${kernel}/media/studioLaunchpad.css';
    import '${kernel}/media/style.css';
    import '@vscode/codicons/dist/codicon.css';
    export { LaunchpadLibrary } from '${kernel}/studioLaunchpadLibrary.ts';
    export { libraryArtwork, storeArtwork } from '${kernel}/studioLaunchpadCards.ts';
    export { projectAvatarDataUrl } from '@steamharness/project-card-metadata/avatar';` },
    bundle: true, outdir: 'out', globalName: 'cards', loader: { '.ttf': 'dataurl' }, write: false });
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
    await checkFolderCoverSize(page);
    await checkPublishedIdentity(page);
  } finally { await page.close(); }
}

if (import.meta.main) {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.STUDIO_START_TEST_BROWSER_PATH || undefined });
  try { await checkLibraryPalette(browser); console.log('Library artwork: light, dark and both high-contrast themes passed'); }
  finally { await browser.close(); }
}
