import type { BotSetting, BotSettingCollection, BotSettingScope, BotSettingsResult } from 'steamharness/runtime-storage';
import { t } from '../localization';
import { requestAction } from './action-dialog';
import { botPanelStatus } from './bot-panel-status';
import { iconButton } from './ui';
import './bot-settings.css';

type RequestSettings = (collection: BotSettingCollection, input: object) => Promise<BotSettingsResult>;
const node = <T extends keyof HTMLElementTagNameMap>(tag: T, text = '') => Object.assign(document.createElement(tag), { textContent: text });
const button = (title: string, action: () => void) => Object.assign(node('button', title), { type: 'button', className: 'prompt-button', onclick: action });
const label = (title: string, control: HTMLElement) => { const element = node('label', title); element.append(control); return element; };
const option = (title: string, value: string) => Object.assign(node('option', title), { value });

export function openBotSettings(options: { identity: string; conversation?: string; request: RequestSettings; readOnly?: boolean; upgrade?: boolean; onClose?(): void; embedded?: boolean }) {
  const dialog = node('dialog'); dialog.className = 'conversation-dialog bot-settings-dialog';
  const lifetime = new AbortController(); let version = 0, busy = false;
  const title = node('h2', t('Variables and bindings')); title.id = `settings-${crypto.randomUUID()}`;
  dialog.setAttribute('aria-labelledby', title.id);
  const header = node('header'); header.append(title, iconButton('close', t('Close'), () => dialog.close()));
  const body = node('div'); body.className = 'dialog-body';
  const status = node('p'); status.setAttribute('role', 'status');
  const list = node('ul'), editor = node('div'), controls = node('div'); controls.className = 'bot-settings-controls';
  const collection = node('select'); collection.append(option(t('Variables'), 'variables'), option(t('Bindings'), 'bindings'));
  const scope = node('select'); scope.append(option(t('Bot defaults'), 'bot'));
  if (options.conversation) { scope.append(option(t('This conversation'), 'conversation')); scope.value = 'conversation'; }
  const collectionId = () => collection.value as BotSettingCollection;
  const layer = () => scope.value as BotSettingScope;
  const alive = (ticket: number) => !lifetime.signal.aborted && ticket === version;
  const error = () => { status.dataset.state = 'error'; status.textContent = t('Could not apply this setting. Check the fields and refresh if another edit was made.'); };
  const refresh = () => { void load(); };
  const format = (value: unknown) => JSON.stringify(value, null, 2);
  function edit(entry?: BotSetting) {
    const ticket = ++version;
    editor.replaceChildren(); status.textContent = '';
    if (options.readOnly) {
      if (entry) editor.append(node('h3', entry.name), node('pre', format(entry.definition)));
      return;
    }
    const form = node('form'), name = node('input'), area = node('textarea'), mode = node('select');
    name.required = true; name.value = entry?.name ?? ''; name.readOnly = !!entry;
    const binding = collectionId() === 'bindings';
    mode.append(option(t('JSON value'), 'value'), option(t('Credential reference'), 'credential'));
    const data = entry?.definition;
    mode.value = data && 'credential' in data && !binding ? 'credential' : 'value';
    const initial = () => binding ? { operation: 'command.run', target: 'report', environment: { REGION: 'deploy.region' } }
      : mode.value === 'credential' ? { alias: '', kind: 'api-key' } : '';
    area.value = format(data ? binding ? data : 'value' in data ? data.value : 'credential' in data ? data.credential : null : initial());
    area.rows = 6; area.spellcheck = false; mode.onchange = () => { area.value = format(initial()); };
    form.append(label(t('Name'), name));
    if (!binding) form.append(label(t('Value type'), mode));
    form.append(label(binding ? t('Binding definition (JSON)') : t('Public JSON or vault reference only'), area));
    const save = button(t('Save'), () => {}); save.type = 'submit';
    form.append(save, button(t('Cancel'), refresh));
    form.onsubmit = async event => {
      event.preventDefault(); if (busy || !alive(ticket)) return;
      let value: unknown;
      try { value = JSON.parse(area.value); } catch { status.textContent = t('Enter valid JSON.'); return; }
      busy = true; save.disabled = true;
      try {
        await options.request(collectionId(), { action: 'set', name: name.value, scope: layer(), definition: binding ? value : { [mode.value]: value }, expectedRevision: entry?.scope === layer() ? entry.revision : null });
        if (alive(ticket)) refresh();
      } catch { if (alive(ticket)) error(); } finally { busy = false; save.disabled = false; }
    };
    editor.append(form); name.focus();
  }
  async function load() {
    const ticket = ++version; editor.replaceChildren(); status.dataset.state = 'loading'; status.textContent = t('Loading…');
    const collection = collectionId(), scope = layer();
    const key = `${collection}:${scope}`;
    if (list.dataset.key !== key) { list.replaceChildren(); list.dataset.key = key; }
    list.inert = true;
    try {
      const result = await options.request(collection, { action: 'list', scope: scope === 'bot' ? 'bot' : 'effective' });
      if (!alive(ticket)) return;
      if (!result.entries?.length) botPanelStatus(status, t('No saved settings.'), 'symbol-variable');
      else { status.dataset.state = 'ready'; status.textContent = ''; }
      list.replaceChildren(); list.inert = false;
      for (const row of result.entries ?? []) {
        const item = node('li'); item.append(node('strong', row.name), node('small', t(row.scope === 'conversation' ? 'This conversation' : 'Bot defaults')));
        item.append(button(t(options.readOnly ? 'Details' : 'Edit'), async () => {
          const selected = ++version;
          editor.replaceChildren(); status.textContent = t('Loading…');
          try {
            const result = await options.request(collection, { action: 'get', name: row.name, scope: row.scope });
            if (alive(selected)) { if (result.entry) edit(result.entry); else refresh(); }
          } catch { if (alive(selected)) error(); }
        }));
        if (!options.readOnly && scope === row.scope) {
          const remove = t(scope === 'conversation' ? 'Restore inheritance' : 'Delete');
          item.append(button(remove, async () => {
            if (await requestAction({ title: remove, confirm: remove, description: row.name, danger: true, signal: lifetime.signal }) === undefined || lifetime.signal.aborted) return;
            try { await options.request(collection, { action: 'delete', scope, name: row.name, expectedRevision: row.revision }); refresh(); } catch { error(); }
          }));
        }
        list.append(item);
      }
    } catch { if (alive(ticket)) { list.inert = false; error(); } }
  }
  scope.onchange = refresh; collection.onchange = refresh;
  controls.append(label(t('Collection'), collection), label(t('Scope'), scope));
  if (!options.readOnly) controls.append(button(t('Add'), () => edit()));
  controls.append(iconButton('refresh', t('Refresh'), refresh));
  const identity = node('p', options.identity); identity.className = 'bot-settings-identity'; body.append(identity);
  if (options.conversation) body.append(node('p', options.conversation));
  if (options.readOnly) body.append(node('p', t('Read-only')));
  if (options.upgrade) { botPanelStatus(status, t('Update the project Core and CLI to manage Bot settings.'), 'extensions', 'upgrade'); body.append(status); }
  else body.append(controls, status, list, editor);
  dialog.append(header, body); document.body.append(dialog);
  dialog.addEventListener('close', () => { lifetime.abort(); dialog.remove(); options.onClose?.(); }, { once: true });
  if (options.embedded) dialog.show(); else dialog.showModal();
  if (!options.upgrade) refresh();
  return () => dialog.close();
}
