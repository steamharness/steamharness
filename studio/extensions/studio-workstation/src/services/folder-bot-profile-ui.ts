import { parseFolderBotProfile, type FolderBotProfile } from '../../../../../core/src/executor/bot-profile.ts';
import type { FolderBot } from './folder-bot-store.ts';
import type { LocalProject, VscodeLike } from './vscode-types.ts';

export type Translate = (zh: string, en: string) => string;
const rank = ['read-only', 'workspace', 'auto'];

export function effectiveFolderBotPermission<T extends string>(original: T, profile?: FolderBotProfile): T {
  const limit = profile?.tools?.ceiling;
  return limit && rank.indexOf(limit) < rank.indexOf(original) ? limit as T : original;
}

export function folderBotProfileSummary(profile: FolderBotProfile, localized: Translate): string {
  return [profile.responsibility && `${localized('职责说明', 'Responsibilities')}: ${profile.responsibility}`,
    profile.modelId && `${localized('默认模型', 'Default model')}: ${profile.modelId}`,
    profile.skills && `${localized('技能', 'Skills')}: ${profile.skills === 'off' ? localized('关闭', 'Off') : profile.skills.join(', ')}`,
    profile.tools?.ceiling && `${localized('工具权限上限', 'Tool permission ceiling')}: ${profile.tools.ceiling}`,
    profile.tools?.disabled?.length && `${localized('禁用工具', 'Disabled tools')}: ${profile.tools.disabled.join(', ')}`,
  ].filter(Boolean).join('\n') || localized('逐项跟随本体', 'Follow the source for each setting');
}

export async function editFolderBotProfile(vscode: VscodeLike, row: FolderBot, project: LocalProject, source: string,
  permission: string, localized: Translate): Promise<FolderBotProfile | undefined> {
  const { window } = vscode;
  if (!window.showQuickPick || !window.showInputBox) return;
  const profile = parseFolderBotProfile(row.profile);
  const follow = localized('跟随本体', 'Follow source'), overridden = localized('分身覆盖', 'Instance override');
  const supported = project.runtime?.folderBotProfileVersion === 1;
  if (!supported) {
    const reset = localized('清除全部覆盖', 'Reset all overrides');
    const choice = await window.showWarningMessage(localized('更新源项目的 CLI 和 Core 后即可编辑分身档案。', 'Update the source project CLI and Core to edit the folder Bot profile.'),
      ...(row.profile ? [reset] : []));
    return choice === reset ? {} : undefined;
  }
  const fields = project.fields as { name?: string; fixedValue?: unknown; defaultValue?: unknown; options?: { value: string; label?: string }[] }[];
  const model = fields.find(field => field.name === 'model');
  const models = model?.options ?? [];
  const inheritedModel = typeof model?.fixedValue === 'string' ? model.fixedValue : typeof model?.defaultValue === 'string' ? model.defaultValue
    : localized('按本体运行时的模型配置', 'Resolved by the source runtime');
  const label = {
    responsibility: localized('职责说明', 'Responsibilities'), modelId: localized('默认模型', 'Default model'), skills: localized('技能', 'Skills'),
    ceiling: localized('工具权限上限', 'Tool permission ceiling'), disabled: localized('禁用工具', 'Disabled tools'),
  };
  const display = <K extends keyof typeof label>(key: K, hasOverride: boolean, detail: string) => ({ key, label: label[key], description: hasOverride ? overridden : follow, detail });
  const item = await window.showQuickPick([
    display('responsibility', !!profile.responsibility, profile.responsibility ?? localized('使用本体指令', 'Source project instructions')),
    display('modelId', !!profile.modelId, profile.modelId ? models.find(option => option.value === profile.modelId)?.label ?? profile.modelId : inheritedModel),
    display('skills', profile.skills !== undefined, profile.skills === 'off' ? localized('关闭', 'Off') : profile.skills?.join(', ') ?? localized('使用本体的技能设置', 'Source skill settings')),
    display('ceiling', !!profile.tools?.ceiling, effectiveFolderBotPermission(permission, profile)),
    display('disabled', !!profile.tools?.disabled?.length, profile.tools?.disabled?.join(', ') ?? localized('只应用本体及宿主工具策略', 'Source and host tool policies only')),
  ], { title: `${localized('分身档案', 'Folder Bot profile')}: ${row.name} · ${source}`, matchOnDetail: true });
  if (!item) return;
  const key = item.key;
  const options = [{ label: follow, value: 'inherit' }, { label: localized('设置覆盖', 'Set override'), value: 'set' },
    ...(key === 'skills' ? [{ label: localized('关闭技能', 'Turn skills off'), value: 'off' }] : [])];
  const mode = await window.showQuickPick(options, { title: label[key] });
  if (!mode) return;
  if (mode.value === 'inherit') {
    if (key === 'ceiling' || key === 'disabled') profile.tools = { ...profile.tools, [key]: undefined };
    else delete profile[key];
    return parseFolderBotProfile(profile);
  }
  if (key === 'ceiling') {
    const selected = await window.showQuickPick([{ label: localized('只读', 'Read only'), value: 'read-only' as const },
      { label: localized('工作区', 'Workspace'), value: 'workspace' as const }].filter(option => rank.indexOf(option.value) <= rank.indexOf(permission)), { title: label[key] });
    if (!selected) return;
    return parseFolderBotProfile({ ...profile, tools: { ...profile.tools, ceiling: selected.value } });
  }
  if (key === 'skills' && mode.value === 'off') return parseFolderBotProfile({ ...profile, skills: 'off' });
  if (key === 'modelId' && typeof model?.fixedValue === 'string') {
    await window.showWarningMessage(localized('本体已锁定模型，分身不能覆盖。', 'The source project has a fixed model. The instance cannot override it.'));
    return;
  }
  const initial = key === 'disabled' ? profile.tools?.disabled?.join(', ') : key === 'skills' ? (Array.isArray(profile.skills) ? profile.skills.join(', ') : '') : profile[key];
  const input = await window.showInputBox({ title: label[key], value: initial ?? '',
    prompt: key === 'disabled' || key === 'skills' ? localized('使用已声明的名称，以逗号分隔', 'Use declared names separated by commas')
      : key === 'modelId' ? localized('使用当前模型配置中的 ID', 'Use an ID from the current model configuration') : undefined,
    validateInput: value => value.trim() ? undefined : localized('请输入值，或选择跟随本体。', 'Enter a value, or choose Follow source.') });
  if (!input?.trim()) return;
  const values = input.split(/[,，]/u).map(value => value.trim()).filter(Boolean);
  if (key === 'disabled') return parseFolderBotProfile({ ...profile, tools: { ...profile.tools, disabled: values } });
  return parseFolderBotProfile({ ...profile, [key]: key === 'skills' ? values : input.trim() });
}
