import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';

const source = path.resolve(import.meta.dirname, '../docs');
const target = path.join(import.meta.dirname, '.content');
const pages = ['index.mdx', 'cli', 'concepts', 'core-api', 'guides'];
await rm(target, { recursive: true, force: true });
await mkdir(path.join(target, 'en'), { recursive: true });
await Promise.all([...pages, 'images', 'docs.json', ...pages.map(page => `en/${page}`)].map(item =>
  cp(path.join(source, item), path.join(target, item), { recursive: true }),
));
