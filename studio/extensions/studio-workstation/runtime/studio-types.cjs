'use strict';
const path = require('node:path');
const fs = require('node:fs');

// tsserver loads this package from the extension's private node_modules.
function sdkDirectory() {
  const root = path.resolve(__dirname, '../../../../..');
  const vendor = path.basename(root) === 'studio-web' ? path.dirname(root) : path.join(root, 'vendor');
  const modules = process.env.STEAMHARNESS_STUDIO_PROJECT_MODULES ||
    (fs.existsSync(path.join(root, 'build-in/build-in-developer-assistant'))
      ? path.join(root, 'build-in/build-in-developer-assistant/node_modules')
      : path.join(vendor, 'developer-assistant/node_modules'));
  return fs.realpathSync(path.join(modules, 'steamharness'));
}

function followsStudio(filename) {
  for (let dir = path.dirname(filename); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (path.basename(dir) === 'node_modules') return false;
    if (!fs.existsSync(path.join(dir, 'steamharness.json'))) continue;
    const manifest = path.join(dir, 'package.json');
    if (!fs.existsSync(manifest)) continue;
    try { return JSON.parse(fs.readFileSync(manifest, 'utf8')).steamharnessRuntimeSource === 'studio'; }
    catch { return false; }
  }
  return false;
}

module.exports = ({ typescript: ts }) => ({
  create(info) {
    const host = info.languageServiceHost;
    const original = host.resolveModuleNameLiterals;
    if (!original) return info.languageService;
    host.resolveModuleNameLiterals = function (imports, file, ...args) {
      const results = original.call(this, imports, file, ...args);
      const sdk = name => name === 'steamharness' || name.startsWith('steamharness/');
      if (!imports.some(item => sdk(item.text)) || !followsStudio(file)) return results;
      return imports.map(({ text }, i) => {
        if (!sdk(text)) return results[i];
        try {
          const root = sdkDirectory();
          const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
          const target = pkg.exports?.['.' + text.slice('steamharness'.length)]?.types;
          if (target && pkg.name === 'steamharness') {
            const resolvedFileName = fs.realpathSync(path.resolve(root, target));
            if (resolvedFileName.startsWith(root + path.sep)) {
              return { resolvedModule: { resolvedFileName, extension: ts.Extension.Dts, isExternalLibraryImport: true } };
            }
          }
        } catch { /* The Studio runtime check reports missing packages. */ }
        return { resolvedModule: undefined };
      });
    };
    return info.languageService;
  },
});
