import path from 'node:path';
import { fileURLToPath } from 'node:url';
import contentDocs, { validateOptions as validateContentDocsOptions } from '@docusaurus/plugin-content-docs';
import { remarkReleaseIndex } from './release-index.mjs';

const docsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.content');
const include = ['index.mdx', 'cli/**/*.mdx', 'concepts/**/*.mdx', 'core-api/**/*.mdx', 'guides/**/*.mdx'];

export default function publicDocs(context, options) {
  const english = context.i18n.currentLocale === 'en';
  return contentDocs(context, {
    ...options,
    id: 'default',
    path: english ? path.join(docsRoot, 'en') : docsRoot,
    routeBasePath: '/',
    include,
    sidebarPath: path.resolve(path.dirname(fileURLToPath(import.meta.url)), english ? 'sidebars.en.mjs' : 'sidebars.zh.mjs'),
    sidebarCollapsed: false,
    breadcrumbs: true,
    remarkPlugins: [[remarkReleaseIndex, { root: docsRoot, english }]],
    editUrl: ({ docPath }) => `https://github.com/steamharness/steamharness/edit/dev/docs/${english ? 'en/' : ''}${docPath}`,
  });
}

export const validateOptions = validateContentDocsOptions;
