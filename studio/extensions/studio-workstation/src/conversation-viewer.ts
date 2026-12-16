import { generatedAvatarUrl } from '../../../../shared/avatar-fallback/index';
import type { AccountState } from './workflow-auth-client';

/** A visual hint, never a project login. Do not forward the account or its server URL. */
export function conversationViewer(state: AccountState) {
  if (!state.user || (state.status !== 'authenticated' && state.status !== 'checking')) {
    return { version: 1, signedIn: false };
  }
  const image = state.user.avatarUrl;
  const avatarUrl = image && image.length <= 1024 * 1024 && /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/]+=*$/i.test(image)
    ? image : generatedAvatarUrl(state.user.userId);
  return { version: 1, signedIn: true, avatarUrl };
}
