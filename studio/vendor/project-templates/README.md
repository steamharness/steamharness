# Project Templates

The CLI owns `src/project-templates.ts` and `src/project-templates/`.
The snapshot holds the sources Studio copies into new projects. During the extension build, the workspace's locked frontend toolchain also builds the Kanban example's static preview.
After changing the CLI templates, run `node scripts/sync-project-templates.mjs` in Studio.
The extension build bundles this module and its assets into `dist/`.
