import { botListPageSize } from '../bot-management-protocol';
import type { BotSetting, BotSettingCollection, BotSettingScope, BotSettingsResult } from 'steamharness/runtime-storage';
import { t } from '../localization';
import { requestAction } from './action-dialog';
import { BotListPager, finishBotForm, botEditorHeading, botRowMenu, type BotRowAction } from './bot-management-controls';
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
  let entries: NonNullable<BotSettingsResult['entries']> = [];
  let origin: HTMLButtonElement | undefined;
  const pager = new BotListPager(index => render(index));
  const listing = node('section'); listing.className = 'bot-settings-listing'; editor.className = 'bot-settings-editor'; editor.hidden = true;
  const refresh = () => { void load(); };
  const returnToList = () => {
    if (busy) return;
    list.inert = pager.element.inert = false;
    ++version; delete dialog.dataset.page; editor.replaceChildren(); editor.hidden = true; listing.hidden = false; status.textContent = '';
    if (!entries.length) botPanelStatus(status, t('No saved settings.'), 'symbol-variable');
    origin?.focus({ preventScroll: true });
  };
  const format = (value: unknown) => JSON.stringify(value, null, 2);
  function edit(entry?: BotSetting) {
    const ticket = ++version;
    const binding = collectionId() === 'bindings';
    const heading = options.readOnly && entry ? entry.name : binding ? t(entry ? 'Edit binding' : 'Add binding') : t(entry ? 'Edit variable' : 'Add variable');
    dialog.dataset.page = 'editor'; listing.hidden = true; editor.hidden = false; status.textContent = ''; body.scrollTop = 0;
    editor.replaceChildren(botEditorHeading(heading, returnToList));
    if (options.readOnly) {
      if (entry) editor.append(node('pre', format(entry.definition)));
      editor.querySelector('button')?.focus();
      return;
    }
    const form = node('form'), name = node('input'), area = node('textarea'), mode = node('select');
    name.required = true; name.value = entry?.name ?? ''; name.readOnly = !!entry;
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
    finishBotForm(form, returnToList);
    form.onsubmit = async event => {
      event.preventDefault(); if (busy || !alive(ticket)) return;
      let value: unknown;
      try { value = JSON.parse(area.value); } catch { status.textContent = t('Enter valid JSON.'); return; }
      busy = true; form.inert = true;
      try {
        await options.request(collectionId(), { action: 'set', name: name.value, scope: layer(), definition: binding ? value : { [mode.value]: value }, expectedRevision: entry?.scope === layer() ? entry.revision : null });
        if (alive(ticket)) { busy = false; returnToList(); refresh(); }
      } catch { if (alive(ticket)) error(); } finally { busy = false; form.inert = false; }
    };
    editor.append(form); (entry ? area : name).focus();
  }
  function render(index: number) {
    const collection = collectionId(), scope = layer();
    const pages = Math.max(1, Math.ceil(entries.length / botListPageSize)); index = Math.min(index, pages - 1);
    const restoreName = origin?.dataset.name;
    list.replaceChildren();
    for (const row of entries.slice(index * botListPageSize, (index + 1) * botListPageSize)) {
      const item = node('li');
      const open = async () => {
        origin = select;
        const ticket = ++version; status.dataset.state = 'loading'; status.textContent = t('Loading…');
        try {
          const result = await options.request(collection, { action: 'get', name: row.name, scope: row.scope });
          if (alive(ticket)) { if (result.entry) edit(result.entry); else refresh(); }
        } catch { if (alive(ticket)) error(); }
      };
      const select = button('', open); select.className = 'bot-setting-row'; select.dataset.name = row.name;
      select.append(node('strong', row.name), node('small', t(row.scope === 'conversation' ? 'This conversation' : 'Bot defaults')));
      if (row.name === restoreName) origin = select;
      const actions: BotRowAction[] = [{ label: t(options.readOnly ? 'Details' : 'Edit'), icon: options.readOnly ? 'preview' : 'edit', run: open }];
      if (!options.readOnly && scope === row.scope) {
        const remove = t(scope === 'conversation' ? 'Restore inheritance' : 'Delete');
        actions.push({ label: remove, icon: 'trash', danger: true, run: async () => {
          const ticket = version;
          if (await requestAction({ title: remove, confirm: remove, description: row.name, danger: true, signal: lifetime.signal }) === undefined || !alive(ticket)) return;
          try { await options.request(collection, { action: 'delete', scope, name: row.name, expectedRevision: row.revision }); if (alive(ticket)) refresh(); }
          catch { if (alive(ticket)) error(); }
        } });
      }
      item.append(select, botRowMenu(item, row.name, actions)); list.append(item);
    }
    pager.show(index, index + 1 < pages ? index + 1 : undefined, pages);
  }
  async function load() {
    const ticket = ++version; status.dataset.state = 'loading'; status.textContent = t('Loading…');
    const collection = collectionId(), scope = layer();
    const key = `${collection}:${scope}`;
    if (list.dataset.key !== key) { entries = []; list.replaceChildren(); list.dataset.key = key; pager.reset(); }
    list.inert = pager.element.inert = add.disabled = true;
    try {
      const result = await options.request(collection, { action: 'list', scope: scope === 'bot' ? 'bot' : 'effective' });
      if (!alive(ticket)) return;
      const restoreFocus = list.contains(document.activeElement);
      entries = result.entries ?? []; render(pager.index);
      if (restoreFocus) (origin?.isConnected ? origin : add).focus({ preventScroll: true });
      if (!entries.length) botPanelStatus(status, t('No saved settings.'), 'symbol-variable');
      else { status.dataset.state = 'ready'; status.textContent = ''; }
    } catch { if (alive(ticket)) error(); }
    finally { if (alive(ticket)) list.inert = pager.element.inert = add.disabled = false; }
  }
  const add = button(t('Add variable'), () => { origin = add; edit(); }); add.classList.add('primary');
  scope.onchange = refresh; collection.onchange = () => { add.textContent = t(collectionId() === 'bindings' ? 'Add binding' : 'Add variable'); refresh(); };
  controls.append(label(t('Collection'), collection), label(t('Scope'), scope));
  if (!options.readOnly) controls.append(add);
  controls.append(iconButton('refresh', t('Refresh'), refresh));
  const identity = node('p', options.identity); identity.className = 'bot-settings-identity'; body.append(identity);
  if (options.conversation) body.append(node('p', options.conversation));
  if (options.readOnly) body.append(node('p', t('Read-only')));
  if (options.upgrade) { botPanelStatus(status, t('Update the project Core and CLI to manage Bot settings.'), 'extensions', 'upgrade'); body.append(status); }
  else { listing.append(controls, list, pager.element); body.append(status, listing, editor); }
  dialog.append(header, body); document.body.append(dialog);
  dialog.addEventListener('close', () => { lifetime.abort(); dialog.remove(); options.onClose?.(); }, { once: true });
  if (options.embedded) dialog.show(); else dialog.showModal();
  if (!options.upgrade) refresh();
  return () => dialog.close();
}
