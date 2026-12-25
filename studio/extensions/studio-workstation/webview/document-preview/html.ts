import { t } from '../localization';
import { button, element, type PreviewRenderer } from './view';

const render: PreviewRenderer = async (bytes, context, signal, name) => {
  signal.throwIfAborted();
  const html = new TextDecoder('utf-8').decode(bytes);
  const frame = element('iframe', 'preview-frame preview-html');
  frame.title = name;
  frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.srcdoc = html;
  const tools = element('div');
  if (context.openSource) {
    tools.append(button('code', t('Open Source'), () => context.openSource!()));
  }
  return {
    element: frame,
    tools: tools.childElementCount ? tools : undefined,
    dispose: () => { frame.srcdoc = ''; frame.remove(); },
  };
};
export default render;
