import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { publicNotes, releaseCatalog, withReleaseNavigation } from '../../docs/scripts/release-notes.mjs';

const docsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.content');
const { navigation } = JSON.parse(readFileSync(path.join(docsRoot, 'docs.json'), 'utf8'));

export function createSidebars(language) {
  const languages = withReleaseNavigation(navigation.languages, releaseCatalog(docsRoot, publicNotes), publicNotes);
  const { tabs } = languages.find(item => item.language === language);
  const docId = item => language === 'en' ? item.replace(/^en\//u, '') : item;
  function sidebar({ groups }) {
    return groups.map(group => ({
      type: 'category',
      label: group.group,
      collapsed: false,
      items: group.pages.map(item => typeof item === 'string' ? docId(item) : ({
        type: 'category',
        label: item.label,
        link: { type: 'doc', id: docId(item.path) },
        items: item.items.map(docId),
      })),
    }));
  }
  const [guides, reference, releases] = tabs;
  return { guidesSidebar: sidebar(guides), referenceSidebar: sidebar(reference), releasesSidebar: sidebar(releases) };
}
