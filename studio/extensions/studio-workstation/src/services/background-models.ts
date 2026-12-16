type Model = { id?: string; source: 'system' | 'third-party' };
type Parameters = { fields: readonly unknown[] };
export type BackgroundProject = Parameters & {
  agentModelPolicy?: { allowThirdParty?: boolean };
  entrypoints?: readonly (Parameters & { id: string })[];
};
export type BackgroundSelection = { entrypointId: string; paramValues: Record<string, unknown> };

/** Mirror CLI parameter resolution. An explicit missing model must never fall back to a different provider. */
export function backgroundModels(project: BackgroundProject, models: readonly Model[], selection?: BackgroundSelection) {
  const parameters = selection ? project.entrypoints?.find(item => item.id === selection.entrypointId) ?? project : project;
  const available = models.filter(model => project.agentModelPolicy?.allowThirdParty !== false || model.source === 'system');
  const required = new Set<'system' | 'custom'>();
  for (const raw of parameters.fields ?? []) {
    const field = raw as { name?: string; userSetting?: { key?: string; mode?: string }; defaultValue?: unknown } | null;
    if (field?.userSetting?.key !== 'agent.model') continue;
    const params = selection?.paramValues;
    const value = field.userSetting.mode === 'fixed' ? '' : field.name && params && Object.hasOwn(params, field.name)
      ? params[field.name] : field.defaultValue ?? '';
    const model = value === '' ? available[0] : typeof value === 'string' && available.find(item => item.id === value);
    if (!model) return undefined;
    required.add(model.source === 'system' ? 'system' : 'custom');
  }
  return required;
}
