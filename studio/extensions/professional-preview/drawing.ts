import { element, pager, rememberScroll, zoom, type PreviewContext, type PreviewView } from '../studio-workstation/webview/document-preview/view';
import { t } from '../studio-workstation/webview/localization';
import './drawing.css';

interface Drawing {
  element: SVGSVGElement;
  dispose?(): void;
}

export function drawingPreview(context: PreviewContext, names: string[], render: (index: number) => Drawing,
  layerSelect?: HTMLSelectElement): PreviewView {
  const viewport = element('div', 'preview-scroll drawing-scroll'), page = element('div', 'drawing-page');
  viewport.append(page);
  const tools = element('div'), pages = element('select');
  let drawing: Drawing;
  const layout = () => {
    const box = drawing.element.viewBox.baseVal;
    const w = Math.max(1, viewport.clientWidth - 32);
    const width = w * (context.state.fit ? 1 : context.state.scale);
    page.style.width = `${width}px`; page.style.height = `${width * box.height / box.width}px`;
  };
  const change = (n: number) => {
    const next = render(n - 1), box = next.element.viewBox.baseVal;
    if (!(box.width > 0 && box.height > 0)) { next.dispose?.(); throw new Error(t('No drawing to display.')); }
    drawing?.dispose?.(); drawing = next; page.replaceChildren(next.element);
    pages.selectedIndex = n - 1; viewport.scrollTo(0, 0); layout();
  };
  context.state.page = Math.min(context.state.page, names.length);
  if (names.length > 1) {
    const bar = pager(context, names.length, n => {
      try { change(n); } catch (error) { context.error(error); }
    });
    pages.ariaLabel = t('Page name');
    for (const name of names) pages.add(new Option(name));
    pages.onchange = () => {
      const input = bar.querySelector('input')!; input.valueAsNumber = pages.selectedIndex + 1; input.dispatchEvent(new Event('change'));
    };
    tools.append(bar, pages);
  } else if (names[0]) tools.append(element('span', 'preview-format', names[0]));
  if (layerSelect) tools.append(layerSelect);
  tools.append(zoom(context, layout)); change(context.state.page);
  const resize = new ResizeObserver(layout);
  let forget = () => {};
  return { element: viewport, tools,
    activate() { layout(); resize.observe(viewport); forget = rememberScroll(viewport, context); },
    dispose() { resize.disconnect(); forget(); drawing.dispose?.(); },
  };
}
