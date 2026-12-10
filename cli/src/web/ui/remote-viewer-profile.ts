import type { AccountState } from '../workflow-auth-client';

interface ViewerProfile {
  userId: string;
  displayName: string;
  avatarUrl?: string;
}

export async function readRemoteViewerProfile(fetcher = fetch): Promise<ViewerProfile | undefined> {
  try {
    const response = await fetcher('/_viewer', {
      credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return;
    const { data } = await response.json() as { data?: Partial<ViewerProfile> };
    if (typeof data?.userId !== 'string' || typeof data.displayName !== 'string') return;
    return { userId: data.userId, displayName: data.displayName, avatarUrl: typeof data.avatarUrl === 'string' ? data.avatarUrl : undefined };
  } catch {
    // Older Servers leave the signed-in actor's presentation to the CLI defaults.
    return;
  }
}

export function withRemoteViewerProfile(account: AccountState, profile: ViewerProfile): AccountState {
  if (account.user?.userId !== profile.userId) return account;
  return { ...account, user: { ...account.user, displayName: profile.displayName, avatarUrl: profile.avatarUrl } };
}
