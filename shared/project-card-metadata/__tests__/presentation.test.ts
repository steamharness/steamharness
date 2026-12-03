import { describe, expect, it } from 'vitest';
import { projectPresentation } from '../presentation';

const card = {icon:'bot' as const, iconColor:'#ffffff', iconBackgroundColor:'#286137'};
describe('project presentation', () => {
  it('prefers published name and artwork while defaulting avatar and cover independently', () => {
    const source = projectPresentation('Scanned', card, 'bot');
    expect(source.listed).toBe(false);
    expect(decodeURIComponent(source.avatarUrl)).toContain('#286137');
    const listing = {title:'Listed', projectCard:{...card,icon:'boxes' as const},backgroundUrl:'/cover'};
    const customized = projectPresentation('Scanned',card,'bot',listing);
    expect(customized.name).toBe('Listed'); expect(customized.backgroundUrl).toBe('/cover');
    expect(customized.avatarUrl).not.toBe(source.avatarUrl);
    expect(projectPresentation('Scanned',card,'bot',{...listing, avatarUrl:'/avatar',backgroundUrl:undefined}).avatarUrl).toBe('/avatar');
  });
});
