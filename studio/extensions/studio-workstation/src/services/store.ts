import {
  normalizeServiceChannel,
  serviceChannelFromServerUrl,
} from "../../../../../shared/service-urls/index.ts";
import { serviceLinks } from "./service-links.ts";
import { serviceOrigin } from "./studio-platform.ts";
import type { InternalAccount } from "./vscode-types.ts";

/** Resolve Store links locally; a catalogue response cannot supply a navigation target. */
export function planStoreLink(serverUrl: string, id?: number, model?: string): string {
  const configuredUrl = typeof process === 'undefined' ? undefined : process.env?.STEAMHARNESS_STUDIO_INTERNAL_STORE_URL;
  if (!configuredUrl && !serviceChannelFromServerUrl(serverUrl)) {
    // A self-hosted account can have its own Store. Never send it to a different service.
    return serverUrl.replace(/\/+$/u, '') + '/settings/ai' + (id ? '#ai-product-' + id : '#ai-products');
  }
  const url = new URL(id ? '/ai-plans/' + id : '/?resource=ai-plan', storeUrl({ serverUrl, configuredUrl }));
  if (model && !id) url.searchParams.set('model', model);
  return url.href;
}

export function selectedStoreServer(account?: InternalAccount): string {
  return serviceOrigin(account?.getConnection?.()?.serverUrl || account?.getState?.().serverUrl
    || process.env.STEAMHARNESS_STUDIO_INTERNAL_SERVER_URL
    || serviceLinks(normalizeServiceChannel(process.env.STEAMHARNESS_SERVICE_CHANNEL) ?? "main").server);
}

export function storeUrl(options: {
  serverUrl?: string;
  configuredUrl?: string;
  publish?: boolean;
  project?: { id: string; version?: string };
  surface?: "web" | "studio";
}): string {
  const channel =
    serviceChannelFromServerUrl(options.serverUrl) ??
    normalizeServiceChannel(process.env.STEAMHARNESS_SERVICE_CHANNEL) ??
    "main";
  const url = new URL(serviceOrigin(options.configuredUrl || serviceLinks(channel).store));
  if (options.publish) {
    url.pathname = "/publish";
    if (options.project) {
      url.searchParams.set("projectId", options.project.id);
      if (options.project.version) url.searchParams.set("version", options.project.version);
    }
  } else if (options.project) {
    url.pathname = `/projects/${encodeURIComponent(options.project.id)}`;
  }
  if (options.surface === "studio") {
    url.searchParams.set("surface", "studio");
  }
  return url.toString();
}
