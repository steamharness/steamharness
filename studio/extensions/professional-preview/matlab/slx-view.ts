import { element, button, type PreviewRenderer } from '../../studio-workstation/webview/document-preview/view';
import { t } from '../../studio-workstation/webview/localization';
import { drawingPreview } from '../drawing';
import { parseFile } from '../worker';
import type { Block, System } from './slx';

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}, text?: string) {
  const result = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) result.setAttribute(key, String(value));
  if (text !== undefined) result.textContent = text;
  return result;
}

const symbols: Record<string, string> = {
  Sum: 'Σ', Product: '×', Saturate: 'SAT', Trigonometry: 'sin', VariableTransportDelay: 'τ',
  DiscretePulseGenerator: 'Π', Terminator: '⊣', Demux: 'DMX', 'S-Function': 'S', SubSystem: 'ƒ(u)',
  'Current Measurement': 'A', 'Voltage Measurement': 'V', 'DC Voltage Source': 'DC',
  'Mutual Inductance': 'L', 'PID 1dof': 'PID', 'PSB option menu block': 'powergui',
};

function drawBlock(block: Block) {
  const [x, y, right, bottom] = block.bounds;
  const w = right - x, h = bottom - y, p = block.parameters;
  const type = p.SourceType || block.type;
  const group = svg('g', { transform: `translate(${x} ${y})`, class: 'slx-block', tabindex: 0, role: 'button',
    'aria-label': `${block.name} · ${type}`, 'data-sid': block.id, 'aria-pressed': 'false' });
  group.append(svg('title', {}, `${block.name} · ${type}`));
  if (p.Commented === 'on') group.classList.add('slx-commented');
  const color = block.child !== undefined ? '#e7f0ff' : block.type === 'Reference' ? '#eef7fa'
    : ['Goto', 'From'].includes(type) ? '#fff4de' : '#fff';
  const shape = { class: 'slx-shape', fill: color, stroke: '#34485b', 'stroke-width': 1.15 };
  if (type === 'Sum') group.append(svg('ellipse', { ...shape, cx: w/2, cy: h/2, rx: w/2, ry: h/2 }));
  else if (type === 'Gain') group.append(svg('polygon', { ...shape, points: block.mirror ? `${w},0 0,${h/2} ${w},${h}` : `0,0 ${w},${h/2} 0,${h}` }));
  else group.append(svg('rect', { ...shape, width: w, height: h, rx: ['Inport', 'Outport'].includes(type) ? h/2 : 2 }));
  const caption = p.GotoTag || p.Value || p.Gain || symbols[type] || (type === 'Series RLC Branch' ? p.BranchType : '') || block.name;
  if (type === 'Scope' || type === 'Display') {
    group.append(svg('rect', { x: 4, y: 4, width: Math.max(1, w-8), height: Math.max(1, h-8), rx: 2, stroke: '#547083', fill: '#f5f8fa' }));
    if (type === 'Scope') group.append(svg('path', { d: `M6 ${h/2} q${(w-12)/4} ${-h/2} ${(w-12)/2} 0 t${(w-12)/2} 0`, stroke: '#21789d', fill: 'none' }));
  } else if (type === 'Diode') {
    group.append(svg('path', { d: `M${w/2-7} ${h/2+6}h14l-7 -12z M${w/2-7} ${h/2-6}h14`, stroke: '#34485b', fill: '#34485b' }));
  } else {
    const short = caption.length > Math.max(3, w/4) ? (type === 'Gain' ? 'K' : caption.slice(0, 3)) : caption;
    group.append(svg('text', { x: w/2, y: h/2, 'font-size': Math.min(12, h*.62, (w-3)/Math.max(1, short.length*.6)),
      'dominant-baseline': 'central' }, short));
  }
  if (p.ShowName !== 'off' && !['From', 'Goto', 'Constant', 'Sum', 'Product', 'Gain', 'Terminator'].includes(block.type) &&
      (caption !== block.name || type === 'Scope' || type === 'Display')) {
    const name = block.name.length > 19 ? `${block.name.slice(0, 17)}…` : block.name;
    group.append(svg('text', { x: w/2, y: h+11, class: 'slx-caption' }, name));
  }
  return group;
}

function diagram(system: System) {
  const canvas = svg('svg', { class: 'slx-diagram', 'aria-label': system.name || t('Root system') });
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  function include(x: number, y: number) {
    left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
  }
  const defs = svg('defs');
  const arrow = svg('marker', { id: 'slx-arrow', viewBox: '0 0 8 8', markerWidth: 6, markerHeight: 6, refX: 8, refY: 4, orient: 'auto' });
  arrow.append(svg('path', { d: 'M0 0 L8 4 L0 8 Z', fill: '#346991' })); defs.append(arrow); canvas.append(defs);
  for (const note of [...system.notes].sort((a, b) => Number(b.area) - Number(a.area))) {
    const [x, y, r, b] = note.bounds;
    include(x, y); include(r, b);
    if (note.area) canvas.append(svg('rect', { x, y, width: r-x, height: b-y, fill: '#ededff', stroke: '#717998' }));
    if (note.text) canvas.append(svg('text', { x: (x+r)/2, y: (y+b)/2, 'dominant-baseline': 'central',
      'font-size': Math.min(19, (b-y)*.8, (r-x)/note.text.length) }, note.text));
  }
  for (const wire of system.wires) {
    const last = wire.points.at(-1)!;
    for (const [x,y] of wire.points) include(x,y);
    const line = svg('polyline', { points: wire.points.map(pair => pair.join(',')).join(' '), fill: 'none',
      stroke: wire.signal ? '#346991' : '#526373', 'stroke-width': 1.1, 'stroke-linejoin': 'round' });
    if (wire.signal) line.setAttribute('marker-end', 'url(#slx-arrow)');
    canvas.append(line);
    if (wire.junction) canvas.append(svg('circle', { cx: last[0], cy: last[1], r: 2, fill: '#526373' }));
  }
  for (const block of system.blocks) {
    const [x,y,r,b] = block.bounds; include(x,y); include(r,b);
  }
  if (!system.blocks.length) { include(0,0); include(500,220); canvas.append(svg('text', { x: 250, y: 110 }, t('No drawing to display.'))); }
  const width = right - left + 116, height = bottom - top + 68;
  if (width > 200000 || height > 200000 || height / width > 30) throw new RangeError(t('This file exceeds the preview limits.'));
  canvas.setAttribute('viewBox', `${left - 58} ${top - 28} ${width} ${height}`);
  return canvas;
}

export const renderSlx: PreviewRenderer = async (bytes, context, signal) => {
  const systems = await parseFile<System[]>(bytes, 'SLX', signal);
  const blocks = element('select'), info = element('div', 'slx-info'), count = element('span', 'preview-format');
  blocks.ariaLabel = t('Find block');
  const clear = () => { info.replaceChildren(); info.hidden = true; blocks.value = ''; };
  const result = drawingPreview(context, systems.map(s => s.name || t('Root system')), index => {
    const system = systems[index], canvas = diagram(system);
    count.textContent = t('{0} blocks · {1} lines', system.blocks.length, system.lines);
    clear(); blocks.replaceChildren(new Option(t('Find block'), ''));
    const nodes = new Map<string, SVGGElement>();
    let selected: SVGGElement | undefined;
    function select(block?: Block) {
      selected?.setAttribute('aria-pressed', 'false'); clear();
      if (!block) return;
      selected = nodes.get(block.id); selected?.setAttribute('aria-pressed', 'true');
      blocks.value = block.id; info.hidden = false;
      const p = block.parameters, header = element('div', 'slx-info-title');
      header.append(element('strong', '', block.name), element('span', '', p.SourceType || block.type));
      if (block.child !== undefined) header.append(button('go-to-file', t('Open subsystem'), () => {
        const page = result.tools!.querySelector('.preview-pager input') as HTMLInputElement;
        page.valueAsNumber = block.child! + 1; page.dispatchEvent(new Event('change'));
      }));
      header.append(button('close', t('Close'), () => select())); info.append(header);
      const parameters = element('dl');
      for (const key of ['SourceBlock', 'Value', 'Gain', 'GotoTag', 'SampleTime', 'Inputs', 'Amplitude', 'Frequency', 'Resistance', 'Inductance', 'Capacitance', 'BranchType', 'FunctionName', 'Commented', 'Position']) {
        if (p[key]) parameters.append(element('dt', '', key), element('dd', '', p[key]));
      }
      info.append(parameters);
    }
    for (const block of system.blocks) {
      const group = drawBlock(block); nodes.set(block.id, group); canvas.append(group);
      blocks.add(new Option(block.name, block.id));
      group.onclick = () => select(block);
      group.onkeydown = event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(block); } };
    }
    blocks.onchange = () => {
      select(system.blocks.find(block => block.id === blocks.value));
      nodes.get(blocks.value)?.scrollIntoView({ block: 'center', inline: 'center' });
    };
    return { element: canvas };
  }, blocks);
  result.tools!.append(count);
  const root = element('div', 'slx-view'); root.ariaLabel = t('Simulink structure'); root.append(result.element, info);
  return { ...result, element: root };
};
