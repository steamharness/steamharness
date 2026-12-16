import { parseFolderBotProfile, type FolderBotProfile } from '../../../../../core/src/executor/bot-profile.ts';

const kind = 'steamharness-folder-bot-template';
const invalid = (): never => { throw new Error('Unsupported or invalid folder Bot template.'); };

export function exportFolderBotTemplate(name: string, input: FolderBotProfile | undefined, includeResponsibility: boolean) {
  const profile = parseFolderBotProfile(input);
  // The template never carries a local model selection or tool policy.
  return { kind, version: 1, name, profile: { ...(includeResponsibility && profile.responsibility && { responsibility: profile.responsibility }),
    ...(profile.skills && { skills: profile.skills }) } };
}

export function parseFolderBotTemplate(raw: unknown): { name: string; profile: FolderBotProfile } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !['kind', 'version', 'name', 'profile'].includes(key))) return invalid();
  const value = raw as Record<string, unknown>;
  if (value.kind !== kind || value.version !== 1 || typeof value.name !== 'string' || !value.name.trim() || value.name.length > 80 || /[\r\n\0]/u.test(value.name)
    || !value.profile || typeof value.profile !== 'object' || Object.keys(value.profile).some(key => key !== 'responsibility' && key !== 'skills')) return invalid();
  return { name: value.name.trim(), profile: { ...parseFolderBotProfile(value.profile), tools: { ceiling: 'read-only' } } };
}

export function copyFolderBotProfile(input: FolderBotProfile | undefined, includeLocalPreferences: boolean): FolderBotProfile {
  const profile = parseFolderBotProfile(input);
  // A clean copy can leave out local preferences but never drops a restriction.
  return includeLocalPreferences ? profile : { ...(profile.tools && { tools: profile.tools }), ...(profile.skills && { skills: profile.skills }) };
}
