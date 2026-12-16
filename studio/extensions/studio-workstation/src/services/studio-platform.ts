import type { InternalAccount } from './vscode-types.ts';
export { accountRequest, responseData, serviceOrigin, StudioHttpError } from '../service-request.mts';

export function matchesStudioAccountScope(account: InternalAccount | undefined, expected: unknown): boolean {
  return typeof expected === 'string' && expected.length > 0 && account?.getAccountScopeKey?.() === expected;
}
