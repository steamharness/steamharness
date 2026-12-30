import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  plugins: [tailwindcss()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  esbuild: { jsx: 'automatic' },
  build: {
    outDir: 'dist/steamharness/build/main',
    emptyOutDir: true,
    assetsInlineLimit: file => file.endsWith('.woff2') ? true : undefined,
    rollupOptions: {
      onwarn(warning, warn) {
        // This Vite SPA treats the upstream components as client code.
        if (warning.code !== 'MODULE_LEVEL_DIRECTIVE' || !warning.message.includes('"use client"')) warn(warning);
      },
    },
  },
});
