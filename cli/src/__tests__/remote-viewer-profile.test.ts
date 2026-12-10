import { expect, it, vi } from 'vitest';
import { readRemoteViewerProfile, withRemoteViewerProfile } from '../web/ui/remote-viewer-profile';
import type { AccountState } from '../web/workflow-auth-client';

const account: AccountState = { status: 'authenticated', serverUrl: 'https://server.example', revision: 4,
  user: { userId: 'viewer', displayName: '', email: null } };

it('reads presentation details from the preview cookie and applies them to the same actor only', async () => {
  const viewer = { userId: 'viewer', displayName: 'Viewer', avatarUrl: 'https://server.example/avatar.png' };
  const fetcher = vi.fn(async () => Response.json({ data: viewer }));
  const profile = await readRemoteViewerProfile(fetcher);
  expect(fetcher).toHaveBeenCalledWith('/_viewer', expect.objectContaining({ credentials: 'same-origin', redirect: 'error' }));
  expect(profile).toEqual(viewer);
  expect(withRemoteViewerProfile(account, profile!)).toEqual({ ...account, user: { ...viewer, email: null } });
  expect(withRemoteViewerProfile(account, { ...viewer, userId: 'other' })).toBe(account);
});

it('keeps old Server previews working when the presentation endpoint is unavailable', async () => {
  const fetcher = vi.fn(async () => new Response(null, { status: 404 }));
  await expect(readRemoteViewerProfile(fetcher)).resolves.toBeUndefined();
});
