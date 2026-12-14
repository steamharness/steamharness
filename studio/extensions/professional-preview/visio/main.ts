import { renderPage, type VisioDocument } from 'ooxml-ui/visio';
import { startPreview } from '../../studio-workstation/webview/document-preview/preview';
import type { PreviewRenderer } from '../../studio-workstation/webview/document-preview/view';
import { t } from '../../studio-workstation/webview/localization';
import { drawingPreview } from '../drawing';
import { parseFile } from '../worker';

const render: PreviewRenderer = async (bytes, context, signal) => {
  const document = await parseFile<VisioDocument>(bytes, 'VSDX', signal);
  const pages = document.pages.filter(page => !page.isBackground);
  if (!pages.length) throw new Error(t('No drawing to display.'));
  return drawingPreview(context, pages.map(page => page.name), index => {
    const result = renderPage(document, pages[index], { interactive: false });
    return { element: result.svg, dispose: () => result.dispose() };
  });
};

startPreview({ vsdx: async () => ({ default: render }) });
