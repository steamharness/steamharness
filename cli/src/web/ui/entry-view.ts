import './style.css';
import { InlineEntry } from './entry-preview';
import type { ResourceCard } from '../resource-cards';

// Native preview document. This sandbox has neither a Web session nor any command channel.
const nonce = location.pathname.split('/').at(-1)!;
const root = document.createElement('section');
root.className = 'resource-card';
const row = document.createElement('header');
row.className = 'resource-card-row';
const title = document.createElement('strong');
title.className = 'resource-title';
title.style.flex = '1';
row.append(title);
document.body.append(root);
let view: InlineEntry | undefined;
addEventListener('message', (event) => {
  if (event.source !== parent || event.data?.nonce !== nonce) return;
  const data = event.data;
  if (data.type === 'steamharness:kanban-theme') {
    document.documentElement.dataset.theme = data.theme === 'dark' ? 'dark' : 'light';
    return;
  }
  if (data.type !== 'entry-preview' || !data.preview) return;
  if (!view) {
    const { entryId, kind } = data.preview;
    title.textContent = entryId;
    const card: ResourceCard = { id: nonce, title: entryId, kind, target: { entryId }, entryLink: true, preview: true };
    let first = true;
    view = new InlineEntry(root, row, card, (_action, requestId) => {
      if (first) {
        first = false;
        dispatchEvent(new MessageEvent('message', { data: { ...data, requestId } }));
      } else parent.postMessage({ type: 'steamharness:preview-read', nonce, requestId }, '*');
    });
    row.querySelectorAll('[data-action^=open-],[data-action=workbench]').forEach((item) => item.remove());
  } else dispatchEvent(new MessageEvent('message', { data }));
});
addEventListener('pagehide', () => view?.dispose(), { once: true });
parent.postMessage({ type: 'steamharness:preview-read', nonce, requestId: crypto.randomUUID() }, '*');
