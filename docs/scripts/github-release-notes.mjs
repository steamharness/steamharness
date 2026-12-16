import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { publicNotes, validateReleasePair, verifyReleaseNoteLinks } from './release-notes.mjs';

const docs = path.resolve(import.meta.dirname, '..');
const origin = 'https://docs.steamharness.yuhe.space';
const plans = { studio: ['studio'], steamharness: ['core', 'cli'] };
const titles = { studio: 'Studio', core: 'Core', cli: 'CLI' };

function summarize(source, base) {
  const changes = [...source.matchAll(/^- (.+?) \{\/\* note: [a-z0-9-]+ \*\/\}$/gmu)];
  return changes.slice(0, 5).map(([, text]) => `- ${text.replace(/\]\((\/(?!\/)[^\s)]+)\)/gu, (_match, href) => `](${new URL(href, base)})`)}`);
}

export async function githubReleaseNotes(tag, { docsRoot = docs, base = origin, request = fetch } = {}) {
  const match = /^(studio|steamharness)\/v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/u.exec(tag);
  if (!match) throw new Error('Expected studio/vX.Y.Z or steamharness/vX.Y.Z.');
  const [, target, version] = match;
  const releases = await Promise.all(plans[target].map(async component => {
    const urls = validateReleasePair(docsRoot, component, version);
    await verifyReleaseNoteLinks(base, urls, { request });
    const note = await Promise.all(['', 'en/'].map(locale =>
      readFile(path.join(docsRoot, `${locale}${publicNotes.directory}`, component, `v${version}.mdx`), 'utf8')));
    return { component, urls, note };
  }));
  const body = [];
  if (target === 'studio') {
    body.push('- Windows x64 · 个人安装 / User installer · SHA-256 `SHA256SUMS.txt`',
      '- macOS Apple Silicon · 手动安装和更新 / Manual install and updates · SHA-256 `SHA256SUMS-darwin-arm64.txt`', '');
  }
  for (const [index, locale] of ['zh-CN', 'en'].entries()) {
    body.push(index ? '## Highlights' : '## 更新摘要', '');
    for (const { component, urls, note } of releases) {
      if (releases.length > 1) body.push(`### ${titles[component]}`, '');
      body.push(...summarize(note[index], base), '',
        `[${index ? 'Full release notes' : '完整发布日志'}](${new URL(urls[locale], base)})`, '');
    }
  }
  return body.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.stdout.write(await githubReleaseNotes(process.argv[2]));
}
