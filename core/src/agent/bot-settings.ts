import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { RuntimePersistence } from '../runtime-storage/history';
import { currentBotChildId, currentBotRequestId } from './bot-lifecycle';
import { getUserSettings } from '../user-settings';
import type { BotSettingCollection } from '../runtime-storage/bot-settings';
import type { NodeContext } from '../types/context';

export const BOT_SETTINGS_TOOLS = [
  { name: 'bot_vars', label: 'Bot variables', enabled: true, autoApprove: true },
  { name: 'bot_bindings', label: 'Bot bindings', enabled: true, autoApprove: true },
];
export const BOT_SETTINGS_GUIDANCE = 'When asked to remember an execution default, save it with bot_vars and bind it with bot_bindings. Use scope bot for future conversations or conversation for this chat only. Get values on demand. Never store passwords or tokens as ordinary variables. Reference their vault alias instead. For matching commands use the managed command.run operation of bot_credentials_use. Ordinary shell does not apply bindings. On a missing or conflicting identity stop and ask the user. Never retry with personal credentials. Commit authorship and push authentication are independent.';

export function settingsFor(context: NodeContext) {
  const persistence = context.metadata?.runtimePersistence as RuntimePersistence | undefined;
  if (!persistence?.allowBotSettings) return;
  const store = persistence.botSettings?.({ projectId: context.projectId, entryId: context.entryId }, context.conversation?.conversationId);
  const childId = currentBotChildId();
  if (childId === undefined) return store;
  if (!store?.forChild) throw new Error('The host cannot isolate settings for this child conversation.');
  return store.forChild(childId);
}

function prepareSettingRead(args: unknown): unknown {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const input: Record<string, unknown> = { ...args };
  if (input.action !== 'list' && input.action !== 'get') return args;
  if (input.action === 'list' && input.name === '') delete input.name;
  if (input.expectedRevision === null || input.expectedRevision === '') delete input.expectedRevision;
  const definition = input.definition;
  if (definition && typeof definition === 'object' && !Array.isArray(definition) && !Object.keys(definition).length) delete input.definition;
  return input;
}

export function botSettingsTools(context: NodeContext, readOnly: boolean, turnReadOnly?: (requestId: string) => Promise<boolean>): AgentTool[] {
  if (!settingsFor(context)) return [];
  return BOT_SETTINGS_TOOLS.filter(tool => context.toolPermissions?.getTool(tool.name)?.enabled !== false).map(tool => {
    const variables = tool.name === 'bot_vars';
    const collection: BotSettingCollection = variables ? 'variables' : 'bindings';
    const description = variables ? 'Define a named JSON value as {value:...} or vault reference as {credential:{alias,kind,field?}}. Never supply a secret value.'
      : 'Bind named variables to a managed operation. Use {operation,target,argvPrefix?,parameters?,constraints?,flags?,environment?,credential?}. Target is an exact command program, HTTPS origin, or SSH host:port. argvPrefix narrows commands. Map parameter names, --long command flags or child environment names to variable names. Use constraints for fixed identity or destination arguments. Explicit arguments must agree. credential is a vault-reference variable name. Example: {operation:"command.run",target:"report",environment:{REGION:"deploy.region"}}.';
    return { name: tool.name, label: tool.label, description: `${description} List names and sources, get one definition. Writes default to bot. Delete a conversation override to inherit again.`,
      prepareArguments: prepareSettingRead,
      parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
        action: { type: 'string', enum: readOnly ? ['list', 'get'] : ['list', 'get', 'set', 'delete'] }, name: { type: 'string' },
        scope: { type: 'string', enum: ['effective', 'bot', 'conversation'] }, definition: { type: 'object', additionalProperties: true },
        expectedRevision: { type: ['string', 'null'], description: 'Pass the revision read from the destination layer, or null to create only.' },
      } }, replay: 'never', async execute(_id: string, input: unknown, signal?: AbortSignal) {
        signal?.throwIfAborted();
        const turn = currentBotRequestId();
        const restricted = readOnly || getUserSettings().agent.permissionPolicy === 'read-only' || !!(turn && await turnReadOnly?.(turn));
        signal?.throwIfAborted();
        const store = settingsFor(context);
        if (!store) throw new Error('Bot settings are unavailable for this call.');
        return { content: [{ type: 'text', text: JSON.stringify(store.manage(collection, input, restricted)) }], details: {} };
      },
    } as unknown as AgentTool;
  });
}
