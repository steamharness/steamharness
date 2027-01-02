import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchArchive, maxArchiveBytes, mirrors, packageId, verified } from './texlive.ts';
import { decompress, unpack } from './unpack.ts';

// TeX Live 2025 final (r78234). Only the build reads the full database. The VSIX contains
// a flat file index and the unchanged runtime archives for common offline documents.
const database = {
  size: 2704836,
  sha512: '8746e2ee8b8452b71540d1902c047676b9722dcb1af59f22b95bf4be9101bceb24143a23052e761cbec1590705c7cd7a47dc8b4cd33e5dddd28910c034b9488c',
};
const bundled = new Set([
  'latex', 'l3kernel', 'l3packages', 'oberdiek', 'preprint', 'kastrup', 'xkeyval',
  'ctex', 'xecjk', 'zhnumber', 'fandol', 'ec', 'psnfss', 'times', 'helvetic', 'courier', 'dvips', 'newtx', 'tex-gyre',
]);
const cache = fileURLToPath(new URL('../../../.studio/texlive-2025/', import.meta.url));

async function cached(file, archive) {
  const local = path.join(cache, path.basename(file));
  const existing = await readFile(local).catch(() => undefined);
  if (existing && await verified(archive, existing)) return existing;
  const data = await fetchArchive(file, archive, AbortSignal.timeout(60_000));
  await writeFile(local, data);
  return data;
}

// Limit the flat XeTeX filesystem to distribution runtime data. Ignore binaries, scripts,
// post-install instructions, documentation, development formats and other engines.
const runtime = /^ (?:RELOC|texmf-dist)\/(?:tex\/(?:latex|generic|xelatex|xetex|plain)|fonts\/(?:enc|map|opentype|truetype|type1|tfm|vf|misc|cmap)|bibtex\/bst)\//;
const suffix = /\.(?:sty|cls|clo|def|fd|cfg|ltx|ldf|tex|ini|trsl|lbx|bbx|cbx|dbx|bst|dat|dict|tikz|pgf|otf|ttf|pfb|pfa|tfm|vf|enc|map|tec|cmap|fontspec)$/i;

function metadata(block, prefix = '') {
  const size = Number(block.match(new RegExp('^' + prefix + 'containersize (\\d+)$', 'm'))?.[1]);
  const sha512 = block.match(new RegExp('^' + prefix + 'containerchecksum ([a-f0-9]{128})$', 'm'))?.[1];
  if (!size || !sha512 || size > maxArchiveBytes) throw new Error('Invalid TeX Live archive metadata');
  return { size, sha512 };
}

export function packageIndex(blocks) {
  const packages = [];
  for (const [id, block] of blocks) {
    if (!packageId.test(id) || !/^category (?:Package|TLCore)$/m.test(block) || !/^containersize /m.test(block)) continue;
    const files = block.split('\n').filter(line => runtime.test(line) && suffix.test(line)).map(line => path.posix.basename(line));
    if (!files.length) continue;
    const maps = [...block.matchAll(/^execute add(?:Mixed)?Map (\S+\.map)$/gm)].map(match => match[1]);
    packages.push({ id, ...metadata(block), files, maps: maps.length ? maps : undefined, bundled: bundled.has(id) || undefined });
  }
  return packages;
}

export async function buildTexLive(directory, licenses) {
  await Promise.all([mkdir(cache, { recursive: true }), mkdir(directory, { recursive: true }), mkdir(licenses, { recursive: true })]);
  const bytes = await cached('tlpkg/texlive.tlpdb.xz', database);
  const blocks = new Map(new TextDecoder().decode(await decompress(bytes)).split('\n\n')
    .filter(block => block.startsWith('name ')).map(block => [block.split('\n', 1)[0].slice(5), block]));
  const packages = packageIndex(blocks);
  const offline = packages.filter(p => p.bundled);
  if (offline.length !== bundled.size) throw new Error('Incomplete TeX Live offline set');
  await writeFile(path.join(directory, 'index.json'), JSON.stringify(packages));
  const notices = [];
  for (const p of offline) {
    const file = p.id + '.tar.xz';
    await writeFile(path.join(directory, file), await cached('archive/' + file, p));
    const block = blocks.get(p.id);
    notices.push([p.id, block.match(/^catalogue-license (.*)$/m)?.[1], mirrors[0] + 'archive/' + file].join('\t'));
  }
  await writeFile(path.join(licenses, 'texlive.txt'), notices.join('\n') + '\n');
  for (const [id, prefix, names] of [
    ['fandol', 'doc', ['COPYING', 'README']], ['tex-gyre', 'doc', ['GUST-FONT-LICENSE.txt']],
    ['newtx', 'doc', ['README']], ['latex', 'doc', ['lppl.txt']],
    ['preprint', 'src', ['balance.dtx', 'authblk.dtx', 'figcaps.dtx', 'fullpage.dtx', 'sublabel.dtx']],
    ['kastrup', 'src', ['binhex.dtx']],
  ]) {
    const archive = 'archive/' + id + (prefix === 'src' ? '.source' : '.doc') + '.tar.xz';
    const files = await unpack(await cached(archive, metadata(blocks.get(id), prefix)));
    for (const name of names) await writeFile(path.join(licenses, id + '-' + name), files.get(name));
  }
}
