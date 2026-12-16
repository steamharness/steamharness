import { publicServiceUrls, type ServiceChannel } from '../../../../../shared/service-urls/index.ts';

export function serviceLinks(channel: ServiceChannel) {
  return { ...publicServiceUrls(channel), store: channel === 'dev' ? 'http://localhost:7129' : 'https://store.steamharness.yuhe.space' };
}
