// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { projectAvatarDataUrl } from '@steamharness/project-card-metadata/avatar';
import { aggregateAvatar, bindStudioProjectAppearance, hostedAppearance } from '../web/ui/studio-project-appearance';
import { updateProjectAvatar } from '../web/ui/avatar';
import { projectInformation } from '../web/ui/project-information';
import type { Project } from '../web/workflow-types';

it('matches the open project, updates mounted and lazy legacy images, and preserves entry and user identities', async () => {
  const parent = document.createElement('iframe'); document.body.append(parent);
  const host = parent.contentWindow!;
  vi.stubGlobal('parent', host);
  try {
    const card = { icon: 'bot' as const, iconBackgroundColor: '#4a1650' };
    const entry = { entryId: 'main', root: '.', entry: 'index.ts', name: 'Local', type: 'bot' as const };
    const separate = { ...entry, entryId: 'other', projectCard: { icon: 'boxes' as const, iconBackgroundColor: '#d41234' } };
    const project: Project = { id: 'current', uri: 'file:///sample', folderPath: '/sample', aggregateName: 'Local', name: 'Local', projectType: 'bot',
      entryId: entry.entryId, entryRoot: '/sample', defaultEntry: entry.entryId, entries: [entry, separate], distribution: 'source', aggregateProjectCard: card, entrypoints: [], fields: [] };
    const button = document.createElement('button'); button.id = 'project-info'; document.body.append(button);
    updateProjectAvatar(button, project);
    const local = projectAvatarDataUrl(card, 'bot'); expect(aggregateAvatar(project)).toBe(local);
    const page = projectInformation(project, { studio: true }); document.body.append(page);
    const reply = document.createElement('span'); reply.className = 'message-avatar project-avatar'; reply.innerHTML = '<img>'; document.body.append(reply);
    const user = document.createElement('span'); user.className = 'message-avatar user-avatar'; user.innerHTML = '<img src="user.png">'; document.body.append(user);
    bindStudioProjectAppearance(true);
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', project } }));
    const send = (id: string, avatarUrl: string, source: Window | null = host, published = true, developerName = 'river_dev') => window.dispatchEvent(new MessageEvent('message', { source,
      data: { type: 'workflow-host', projectAppearance: { projectId: id, name: published ? 'Store name' : 'Local', developerName, avatarUrl, published, distribution: 'download' } } }));
    const uploaded = 'data:image/png;base64,YQ==';
    send('different', uploaded); send(project.id, uploaded, null); send(project.id, 'https://example.test/pixel');
    expect(button.querySelector('img')!.src).toBe(local); expect(hostedAppearance(project.id)).toBeUndefined();
    const previousBadge = document.createElement('span'); previousBadge.className = 'lp-published-badge';
    page.querySelector('.lp-detail-identity')!.prepend(previousBadge);
    send(project.id, uploaded);
    for (const img of [button.querySelector('img'), reply.querySelector('img'), page.querySelector('.lp-detail-mark img')]) {
      expect(img?.getAttribute('src')).toBe(uploaded);
    }
    expect(page.querySelector('[data-entry-id="main"] img')).toBeNull();
    const legacy = document.createElement('div'); legacy.className = 'entry-window-row'; legacy.dataset.entryId = 'main';
    const inherited = new Image(); legacy.append(inherited); document.body.append(legacy);
    inherited.src = local; inherited.dispatchEvent(new Event('load'));
    expect(legacy.querySelector('img')).toBeNull();
    expect(page.querySelector('[data-entry-id="other"] img')?.getAttribute('src')).toBe(projectAvatarDataUrl(separate.projectCard, 'bot'));
    expect(page.querySelector('.lp-detail-title')?.textContent).toBe('Store name'); expect(page.querySelector('.lp-published-badge')).toBeNull();
    expect(page.querySelector('.lp-detail-listing')?.textContent).toBe('Listed in Store');
    expect(page.querySelector('.lp-detail-developer')?.textContent).toBe('river_dev');
    expect(projectInformation(project, { studio: true }).querySelector('.lp-detail-developer')?.textContent).toBe('river_dev');
    send(project.id, uploaded, host, true, 'River <Studio>');
    expect(page.querySelectorAll('.lp-detail-developer')).toHaveLength(1);
    expect(page.querySelector('.lp-detail-developer')?.textContent).toBe('River <Studio>');
    expect(page.querySelector('.lp-detail-developer studio')).toBeNull();
    send(project.id, uploaded, host, true, 'private@example.test');
    expect(page.querySelector('.lp-detail-developer')?.textContent).toBe('Not provided');
    expect(page.querySelector('.lp-detail-facts')?.textContent).toContain('Downloaded copy');
    const late = new Image(); reply.replaceChildren(late); late.src = local; late.dispatchEvent(new Event('load'));
    expect(late.src).toBe(uploaded); expect(user.querySelector('img')!.getAttribute('src')).toBe('user.png');
    send(project.id, local, host, false); expect(late.src).toBe(local); expect(page.querySelector('.lp-published-badge')).toBeNull();
    expect(page.querySelector('.lp-detail-developer')).toBeNull();
  } finally { vi.unstubAllGlobals(); document.body.replaceChildren(); }
});
