import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { IM_PROJECT_CARD } from '../scripts/im-component.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const builtins = {
  'steamharness assistant': { icon: 'brain', iconColor: '#eef2ff', iconBackgroundColor: '#4338ca' },
  'Studio Analysis': { icon: 'database', iconColor: '#ecfdf5', iconBackgroundColor: '#047857' },
  'SteamHarness IM': IM_PROJECT_CARD,
};

function contrastRatio(first, second) {
  const luminance = color => {
    const channels = [1, 3, 5].map(index => Number.parseInt(color.slice(index, index + 2), 16) / 255)
      .map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  };
  const firstLuminance = luminance(first), secondLuminance = luminance(second);
  return (Math.max(firstLuminance, secondLuminance) + 0.05) / (Math.min(firstLuminance, secondLuminance) + 0.05);
}

for (const [name, relative] of [
  ['steamharness assistant', 'build-in/build-in-developer-assistant/steamharness.json'],
  ['Studio Analysis', 'build-in/build-in-analysis/steamharness.json'],
]) {
  test(`${name} keeps the redesigned project avatar`, async () => {
    const manifest = JSON.parse(await readFile(path.join(root, relative), 'utf8'));
    assert.deepEqual(manifest.projectCard, builtins[name]);
  });
}

test('built-in avatars use distinct icons, backgrounds, and accessible foreground colors', () => {
  const cards = Object.values(builtins);
  assert.equal(new Set(cards.map(card => card.icon)).size, cards.length);
  assert.equal(new Set(cards.map(card => card.iconBackgroundColor)).size, cards.length);
  for (const card of cards) {
    assert.ok(contrastRatio(card.iconColor, card.iconBackgroundColor) >= 4.5, card.icon);
  }
});

for (const directory of ['build-in/build-in-developer-assistant', 'examples/orbit-dispatch']) {
  test(`${directory} distinguishes every entry from its project and siblings by shape`, async () => {
    const declaration = async relative => JSON.parse(await readFile(path.join(root, directory, relative, 'steamharness.json'), 'utf8'));
    const manifest = await declaration('.');
    const icons = new Set([manifest.projectCard.icon]);
    for (const entry of manifest.entries) {
      const { projectCard } = entry.root === '.' ? entry : await declaration(entry.root);
      assert.ok(projectCard && !icons.has(projectCard.icon), entry.entryId);
      assert.ok(contrastRatio(projectCard.iconColor, projectCard.iconBackgroundColor) >= 4.5, entry.entryId);
      icons.add(projectCard.icon);
    }
  });
}
