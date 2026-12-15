import { Chart, Legend, LineController, LineElement, LinearScale, PointElement, Tooltip } from 'chart.js';
import { startPreview } from '../../studio-workstation/webview/document-preview/preview';
import { button, element, type PreviewRenderer } from '../../studio-workstation/webview/document-preview/view';
import { t } from '../../studio-workstation/webview/localization';
import { parseFile } from '../worker';
import type { Variable } from './parser';
import { renderSlx } from './slx-view';
import './style.css';

Chart.register(LineController, LineElement, LinearScale, PointElement, Legend, Tooltip);
const colors = ['#148c83', '#de752c', '#487ecc', '#c65580', '#8b8b35', '#9756c5'];

function cell(variable: Variable, row: number, column: number): unknown {
  const value = variable.values[row]; return Array.isArray(value) ? value[column] : value;
}

function format(value: unknown): string {
  if (typeof value === 'number') return String(+value.toPrecision(10));
  if (value && typeof value === 'object') {
    if ('r' in value && 'i' in value) return `${value.r} + ${value.i}i`;
    if (Array.isArray(value)) return `[${value.length}]`;
    return `{${Object.keys(value).slice(0, 12).join(', ')}}`;
  }
  return String(value ?? '').slice(0, 4096);
}

const render: PreviewRenderer = async (bytes, context, signal) => {
  const variables = await parseFile<Variable[]>(bytes, 'MAT', signal);
  if (!variables.length) throw new Error(t('No variables to display.'));
  const root = element('div', 'mat-view'), tools = element('div');
  const choose = element('select'), xAxis = element('select');
  choose.ariaLabel = t('Variable'); xAxis.ariaLabel = t('X axis');
  const axisLabel = element('label', 'mat-axis', t('X axis')); axisLabel.append(xAxis);
  for (const v of variables) choose.add(new Option(`${v.name}   [${v.rows} × ${v.columns}]`, v.name));
  const vector = (v: Variable) => v.numeric && v.rows > 1 && v.columns === 1;
  const coordinate = (v: Variable) => /^(t|x|f|time|frequency|freq|index)(_|$)/i.test(v.name);
  const initial = variables.find(v => v.name === context.state.sheet) ?? variables.find(v => vector(v) && !coordinate(v))
    ?? variables.find(v => v.numeric && v.rows > 1) ?? variables[0];
  choose.value = initial.name;
  const plot = element('div', 'mat-plot'), canvas = element('canvas'); plot.append(canvas);
  const position = element('span', 'preview-format');
  const previous = button('chevron-left', t('Previous page'), () => { offset -= 100; drawTable(); });
  const next = button('chevron-right', t('Next page'), () => { offset += 100; drawTable(); });
  const scroll = element('div', 'preview-scroll'), table = element('table', 'sheet-grid'); scroll.append(table);
  const bar = element('div', 'mat-nav'); bar.append(position, previous, next);
  root.append(plot, bar, scroll); tools.append(choose, axisLabel);
  let current = initial, offset = 0, chart: Chart<'line'> | undefined;

  function drawTable() {
    const stop = Math.min(offset + 100, current.rows), count = Math.min(current.columns, 100);
    previous.disabled = offset === 0; next.disabled = stop === current.rows;
    position.textContent = `${current.rows ? offset + 1 : 0}–${stop} / ${current.rows}`
      + (current.columns > count ? ` · ${t('First {0} columns', count)}` : '');
    const header = element('tr'); header.append(element('th', '', '#'));
    for (let x = 0; x < count; ++x) header.append(element('th', '', current.columns === 1 ? current.name : `${current.name}(:, ${x + 1})`));
    const body = element('tbody');
    for (let y = offset; y < stop; ++y) {
      const row = element('tr'); row.append(element('th', '', String(y + 1)));
      for (let x = 0; x < count; ++x) row.append(element('td', '', format(cell(current, y, x))));
      body.append(row);
    }
    table.replaceChildren(header, body); scroll.scrollTo(0, 0);
  }

  function drawChart() {
    chart?.destroy(); chart = undefined;
    axisLabel.hidden = plot.hidden = !current.numeric || current.rows < 2 || !current.columns;
    if (plot.hidden) return;
    const axis = variables.find(v => v.name === xAxis.value);
    const ink = getComputedStyle(root).color;
    const lineCount = Math.min(current.columns, colors.length);
    const datasets = Array.from({ length: lineCount }, (_, column) => {
      const data: { x: number; y: number }[] = [];
      // Retain local extrema so narrow peaks survive downsampling in long signals.
      const step = Math.ceil(current.rows / 4096);
      for (let i = 0; i < current.rows; i += step) {
        let min = i, max = i;
        for (let r = i + 1; r < Math.min(current.rows, i + step); r++) {
          const value = Number(cell(current, r, column));
          if (value < Number(cell(current, min, column))) min = r;
          if (value > Number(cell(current, max, column))) max = r;
        }
        for (const r of min === max ? [min] : [Math.min(min, max), Math.max(min, max)]) {
          data.push({ x: axis ? Number(axis.values[r]) : r + 1, y: Number(cell(current, r, column)) });
        }
      }
      return { data, label: current.columns === 1 ? current.name : `${current.name}(:, ${column + 1})`,
        borderColor: colors[column], pointRadius: current.rows <= 32 ? 3 : 0, borderWidth: 1.6 };
    });
    const scale = { type: 'linear' as const, ticks: { color: ink }, grid: { color: '#85959f35' } };
    chart = new Chart(canvas, { type: 'line', data: { datasets }, options: {
      responsive: true, maintainAspectRatio: false, animation: false, color: ink,
      interaction: { intersect: false, mode: 'nearest' },
      scales: { x: { ...scale, title: { display: true, text: axis?.name ?? t('Index'), color: ink } }, y: scale },
      plugins: { legend: { labels: { color: ink, boxHeight: 2, boxWidth: 18 } } },
    } });
  }
  function select() {
    current = variables[choose.selectedIndex]; offset = 0;
    context.state.sheet = current.name; context.save();
    const axes = variables.filter(v => v !== current && vector(v) && v.rows === current.rows);
    xAxis.replaceChildren(new Option(t('Index'), ''));
    for (const v of axes) xAxis.add(new Option(v.name, v.name));
    if (!coordinate(current)) xAxis.value = axes.find(coordinate)?.name ?? '';
    drawTable(); drawChart();
  }
  choose.onchange = select; xAxis.onchange = drawChart;
  const theme = new MutationObserver(drawChart);
  return { element: root, tools, activate() { select(); theme.observe(document.body, { attributes: true, attributeFilter: ['class'] }); },
    dispose() { chart?.destroy(); theme.disconnect(); } };
};
startPreview({ mat: async () => ({ default: render }), slx: async () => ({ default: renderSlx }) });
