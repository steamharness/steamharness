import { ConversationGitReview } from './conversation-git-review';
import './studio-git-review.css';

declare function acquireVsCodeApi(): { postMessage(message: object): void };
const host = acquireVsCodeApi();
const panel = document.querySelector<HTMLElement>('#git-dock')!;
const review = new ConversationGitReview(request => host.postMessage(request), () => host.postMessage({ type: 'git-refresh' }), {
  panel, action: command => host.postMessage({ type: 'git-action', ...command }),
});

function theme() {
  document.documentElement.dataset.theme = document.body.classList.contains('vscode-dark') ||
    document.body.classList.contains('vscode-high-contrast') ? 'dark' : 'light';
}
theme();
new MutationObserver(theme).observe(document.body, { attributes: true, attributeFilter: ['class'] });
window.addEventListener('message', event => {
  const message = event.data;
  if (message?.type === 'git-display') {
    review.open(message.messageId, message.index);
  } else if (message?.type === 'git-result') {
    review.actionResult(message);
  } else if (message?.type === 'git-reload') {
    review.refreshWorkspace();
  } else if (message) {
    review.receive(message);
  }
});
window.addEventListener('pagehide', () => review.close());
host.postMessage({ type: 'git-ready' });
