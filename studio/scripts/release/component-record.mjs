import { readFileSync } from 'node:fs';
import { digest, validateLock } from '../im-component.mjs';

const read = name => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));

export function verifyComponentRecord(record, lock = read('../../config/im-component.json')) {
  validateLock(lock);
  const { im, capabilities } = record.components ?? {};
  if (im?.version !== lock.version || im.protocol !== lock.protocol || im.sha256 !== lock.sha256 ||
      capabilities !== digest(JSON.stringify(read('../../config/capabilities.json')))) {
    throw new Error('Studio component record differs from the pinned components.');
  }
  const tools = read('../../config/node-toolchain.json');
  if (record.runtime?.nodeVersion !== tools.nodeVersion || record.runtime.pnpmVersion !== tools.pnpmVersion ||
      !/^[a-f0-9]{64}$/.test(record.runtime.toolchainSha256)) {
    throw new Error('Studio toolchain does not match the release tag.');
  }
  for (const unit of ['core','cli']) {
    const runtime = record.runtime?.[unit];
    if (runtime?.version !== read(`../../../${unit}/package.json`).version || !/^[a-f0-9]{64}$/.test(runtime.sha256)) {
      throw new Error(`Studio ${unit} does not match the release tag.`);
    }
  }
}
