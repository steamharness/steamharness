import { describe, expect, it } from 'vitest';
import { parseStoreShareLink, storeShareUrl } from '../store-share';

const origin = 'https://store.example';
const entryId = '784af2d9-240a-45d1-a659-452a21867934';
const entry = `${origin}/projects/${entryId}`;

describe('Store project links', () => {
  it('round-trips an exact release and recognizes an ordinary listing', () => {
    expect(storeShareUrl(origin, entryId, '0.2.0')).toBe(`${entry}?version=0.2.0`);
    expect(parseStoreShareLink(` ${entry}?version=0.2.0 `)).toEqual({ origin, entryId, version: '0.2.0' });
    expect(parseStoreShareLink(entry + '#technical')).toEqual({ origin, entryId });
  });
  it('rejects non-listing paths, ambiguous versions, action URLs, and userinfo', () => {
    for (const link of [entry + '?version=latest', entry + '?version=1.0.0&version=2.0.0', entry + '?download=current', entry + '/files', entry.replace('https:', 'file:'), entry.replace('store.example', 'account@store.example')]) {
      expect(parseStoreShareLink(link)).toBeUndefined();
    }
  });
});
