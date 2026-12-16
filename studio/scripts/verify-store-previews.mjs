import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { publicServiceUrls } from '../../shared/service-urls/index.ts';
import store from '../config/store.json' with { type: 'json' };
import upstream from '../config/upstream.json' with { type: 'json' };
import model from '../extensions/model-preview/package.json' with { type: 'json' };
import professional from '../extensions/professional-preview/catalog.json' with { type: 'json' };
import { compatible, fetchStoreBytes, isBoundPreview, isStorePackage, isTrustedPackage } from '../extensions/studio-workstation/src/store-extension-package.ts';

const modelFormats = model.contributes.customEditors.flatMap(editor => editor.selector.map(selector => selector.filenamePattern.slice(1)));
const expected = new Map([
  ['model', modelFormats],
  ...Object.entries(professional).map(([name, entry]) => [name, entry.formats.map(format => `.${format}`)]),
]);
const base = `${publicServiceUrls('main').server}/api/store/extensions`;

export async function verifyStorePreviews({ verifyKey = store.verifyKey, read = fetchStoreBytes } = {}) {
  const catalog = JSON.parse((await read(`${base}/bindings`, 2 * 1024 * 1024, AbortSignal.timeout(20_000))).toString());
  if (catalog?.errCode !== 0 || !Array.isArray(catalog.data?.items)) throw new Error('Invalid production Store preview bindings.');
  const previews = [...expected].map(([name, formats]) => {
    const capability = `preview.${name}`;
    const matches = catalog.data.items.filter(item => item?.capability === capability);
    const [item] = matches;
    if (matches.length !== 1 || !isStorePackage(item) || !isBoundPreview(item)
      || item.extensionId !== `steamharness.${name}-preview` || !formats.every(format => item.formats.includes(format))) {
      throw new Error(`Missing or invalid production Store binding for ${capability}.`);
    }
    if (item.platform !== 'universal' || !compatible(item, upstream.ref, false)) {
      throw new Error(`${item.extensionId} ${item.version} is not compatible with the desktop Studio release.`);
    }
    if (!isTrustedPackage(item, verifyKey)) throw new Error(`Untrusted production Store signature for ${item.extensionId}.`);
    return item;
  });
  await Promise.all(previews.map(async item => {
    const url = `${base}/${item.entryId}/releases/${item.releaseId}/download`;
    const bytes = await read(url, item.size, AbortSignal.timeout(60_000));
    if (bytes.length !== item.size || createHash('sha256').update(bytes).digest('hex') !== item.sha256) {
      throw new Error(`Production Store archive does not match the signed metadata for ${item.extensionId}.`);
    }
  }));
  return previews;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const item of await verifyStorePreviews()) console.log(`Verified ${item.extensionId} ${item.version}`);
}
