import path from 'node:path';
import { ROOT } from './distribution.mjs';
import { packagePreview } from './package-preview.mjs';
import manifest from '../extensions/model-preview/package.json' with { type: 'json' };

await packagePreview({ source: path.join(ROOT, 'extensions/model-preview'), manifest,
  prepare: ({ notice }) => notice('node_modules/three/LICENSE', 'three.txt') });
