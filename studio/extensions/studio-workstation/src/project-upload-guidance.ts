import { t } from './localization';
import { AuthError, normalizeProjectServerUrl } from './workflow-auth-client';
import type { ProjectServerClient } from './steamharness-server-projects';

type ReviewStatus = 'draft' | 'pending' | 'approved' | 'rejected' | 'withdrawn';
interface PublicationState {
  projectId: string;
  canPublish: boolean;
  latestVersion: string | null;
  listed: boolean;
  readyToList?: boolean;
  storeVersion: string | null;
  latestRevision: { status: ReviewStatus } | null;
  latestCode: { status: ReviewStatus; content: { version: string } } | null;
}

export interface UploadGuidance {
  message: string;
  storeAction?: string;
}

export function uploadConsoleLinks(serverUrl: string, projectId: string) {
  const url = new URL(normalizeProjectServerUrl(serverUrl));
  // Local Studio API sessions use 127.0.0.1; the development Console signs in on localhost.
  if (url.hostname === '127.0.0.1' && url.port === '7126') url.hostname = 'localhost';
  const base = `${url.href.replace(/\/$/, '')}/detail/${encodeURIComponent(projectId)}`;
  return { versions: `${base}/versions`, store: `${base}/store` };
}

function restricted(): UploadGuidance {
  return { message: t('Store publication requires project management access and permission to publish to the Store. Contact your administrator if you need access.') };
}

export async function readUploadGuidance(client: ProjectServerClient, projectId: string, version: string, signal: AbortSignal): Promise<UploadGuidance> {
  let state: PublicationState;
  try {
    state = await client.request<PublicationState>(`/api/store/projects/${encodeURIComponent(projectId)}?page=1&pageSize=1`, signal);
  } catch (error) {
    if (error instanceof AuthError && error.status === 403) return restricted();
    throw error;
  }
  if (state?.projectId !== projectId || typeof state.canPublish !== 'boolean' || state.latestRevision === undefined) {
    throw new Error(t('The server returned an invalid response.'));
  }
  if (state.readyToList && state.canPublish && state.latestCode?.status === 'approved' && state.latestRevision?.status === 'approved') {
    return { message: t('Both reviews passed for version {0}. Confirm listing in the Console.', state.latestCode.content.version), storeAction: t('Open Store project') };
  }
  if (state.listed && state.storeVersion === version) {
    return { message: t('Version {0} is live in the Store. Open Versions to view its publication record.', version) };
  }
  const code = state.latestCode;
  if (code?.status === 'pending') {
    return { message: t('Code for version {0} is under review. Track its progress in Versions.', code.content.version) };
  }
  if (!state.canPublish) return restricted();
  const profile = state.latestRevision;
  if (!profile) return { message: t('Fill in the Store listing. You can submit code for review at the same time.'), storeAction: t('Fill in Store listing') };
  switch (profile.status) {
    case 'draft':
    case 'withdrawn':
      return { message: t('Your Store listing is saved. Open it and submit it for review.'), storeAction: t('Review Store listing') };
    case 'rejected':
      return { message: t('Changes were requested for the Store listing. Read the feedback, edit the listing and resubmit.'), storeAction: t('Edit Store listing') };
    case 'pending':
      return { message: code?.status === 'approved' && code.content.version === version
        ? t('Code approved. Your Store listing is under review.')
        : t('Your Store listing is under review. You can submit code now.'), storeAction: t('View listing review') };
    case 'approved':
      if (state.latestVersion !== version) return { message: t('Only the latest development version can be submitted. Check the current version in Versions.') };
      if (code?.status === 'rejected' && code.content.version === version) {
        return { message: t('Changes were requested for this code version. Open Versions to read the feedback before submitting again.') };
      }
      return { message: t('Your Store listing is approved. In Versions, select Submit code for review for version {0}.', version) };
    default: throw new Error(t('The server returned an invalid response.'));
  }
}
