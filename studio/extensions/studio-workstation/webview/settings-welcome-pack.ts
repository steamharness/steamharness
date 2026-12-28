import type { WelcomeBanner } from '../src/workflow-auth-client';

export function createWelcomePackBanner(section: 'account' | 'models', claim: (offer: WelcomeBanner) => void) {
  const element = document.createElement('div');
  element.className = 'settings-welcome-slot';
  element.hidden = true;
  const titleId = `settings-${section}-welcome-title`;
  const descriptionId = `settings-${section}-welcome-description`;
  element.innerHTML = `<section class="settings-welcome-pack" aria-labelledby="${titleId}">
    <span class="codicon codicon-gift" aria-hidden="true"></span>
    <div><h2 id="${titleId}"></h2><p id="${descriptionId}"></p></div>
    <button type="button" class="primary" aria-describedby="${descriptionId}"></button>
  </section>`;
  const title = element.querySelector('h2')!;
  const description = element.querySelector('p')!;
  const button = element.querySelector('button')!;
  let current: WelcomeBanner | undefined;
  button.addEventListener('click', () => {
    if (current && !current.busy) claim(current);
  });
  return {
    element,
    update(offer?: WelcomeBanner) {
      if (offer === current) return;
      current = offer;
      element.hidden = !offer;
      title.textContent = offer?.title ?? '';
      description.textContent = offer?.description ?? '';
      button.textContent = offer?.action ?? '';
      button.disabled = !offer || offer.busy;
      button.setAttribute('aria-busy', String(!!offer?.busy));
    },
  };
}
