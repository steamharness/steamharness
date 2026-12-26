import { ports, shipment } from './ports.js';
import { drawSky } from './planet.js';

const api = window.steamHarnessKanban;
const $ = id => document.getElementById(id);
const canvas = document.querySelector('canvas');
const nav = document.querySelector('nav');
const ready = (async () => {
  const lang = await api?.getRuntimeLocale().catch(() => 'en');
  const zh = lang === 'zh-CN';
  document.documentElement.lang = zh ? 'zh-CN' : 'en';
  $('origin').textContent = zh ? '环月港' : 'Luna';
  $('dock').textContent = zh ? '停靠泊位' : 'Berth';
  $('limit').textContent = zh ? '单次限重' : 'Capacity';
  $('count').textContent = zh ? '所需航次' : 'Trips';
  for (const port of ports) {
    const button = document.createElement('button');
    button.dataset.port = port.code;
    button.textContent = `${port.code} · ${zh ? port.zh : port.en}`;
    button.onclick = () => select(port.code, load);
    nav.append(button);
  }
  nav.hidden = false;
  const present = () => {
    const { port, tons } = api?.getPresentation()?.params ?? {};
    if (!ports.some(item => item.code === port) || !Number.isInteger(tons) || tons < 1 || tons > 40) return false;
    select(port, tons);
    return true;
  };
  addEventListener('steamharness:kanban-presentation-change', present);
  if (!present()) select('AZR', 16);
})();

let load = 16;
function select(port, tons) {
  const data = shipment(port, tons);
  load = tons;
  const selected = ports.find(item => item.code === port);
  $('name').textContent = document.documentElement.lang === 'zh-CN' ? selected.zh : selected.en;
  $('berth').textContent = data.berth;
  $('capacity').textContent = data.capacity + ' t';
  $('trips').textContent = data.trips;
  for (const button of nav.children) button.setAttribute('aria-pressed', String(button.dataset.port === port));
  if (canvas.dataset.port !== port) {
    canvas.dataset.port = port;
    drawSky(canvas, port);
  }
  return data;
}

new ResizeObserver(() => {
  if (canvas.dataset.port) drawSky(canvas, canvas.dataset.port);
}).observe(canvas);

// Only the instance returned by mount() is addressed. Other atlas pages keep
// their own selection, and the business method also works with no page.
api?.methods.register({
  name: 'focusPort', description: 'Show a port and cargo load in this atlas.',
  inputSchema: { type: 'object', properties: { port: { type: 'string' }, tons: { type: 'number' } }, required: ['port', 'tons'] },
}, async ({ port, tons }, { signal }) => {
  await ready;
  signal.throwIfAborted();
  return select(port, tons);
});
