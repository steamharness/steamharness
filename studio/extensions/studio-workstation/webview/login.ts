import { installContextMenu } from './context-menu';
import './login.css';
import { createSignIn } from './sign-in';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void; setState(state: Record<string, never>): void };
const host = acquireVsCodeApi();
host.setState({});
const render = createSignIn(document.querySelector<HTMLElement>('#login-app')!, host, true);
window.addEventListener('message', event => {
  if (event.data.type === 'account' || event.data.type === 'login-result') render(event.data);
});
installContextMenu(host, () => []);
host.postMessage({ type: 'ready' });
