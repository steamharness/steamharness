import path from 'node:path';
import { publicNotes, releaseCatalog, releaseNotePaths } from '../../docs/scripts/release-notes.mjs';


export function remarkReleaseIndex({ root, english }) {
  const scope = publicNotes;
  const catalog = releaseCatalog(root, scope);
  return (tree, file) => {
    const relative = path.relative(root, file.path ?? '').split(path.sep).join('/');
    const prefix = `${english ? 'en/' : ''}${scope.directory}/`;
    if (!relative.startsWith(prefix)) return;
    const component = relative.slice(prefix.length).replace(/\.mdx$/u, '');
    if (!catalog.has(component)) return;
    const index = tree.children.findIndex(node => node.type === 'mdxFlowExpression' && node.value.trim() === '/* release-versions */');
    if (index === -1) throw new Error(`${relative}: missing {/* release-versions */} marker`);
    const versions = catalog.get(component);
    tree.children[index] = versions.length ? {
      type: 'list', ordered: false, spread: false,
      children: versions.map(version => ({ type: 'listItem', children: [{ type: 'paragraph', children: [{
        type: 'link', url: releaseNotePaths(component, version, scope)[english ? 'en' : 'zh-CN'], children: [{ type: 'text', value: `v${version}` }],
      }] }] })),
    } : { type: 'paragraph', children: [{ type: 'text', value: english ? 'No version notes yet.' : '暂无版本记录。' }] };
  };
}
