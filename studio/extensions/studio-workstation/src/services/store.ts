import {
  normalizeServiceChannel,
  serviceChannelFromServerUrl,
} from "../../../../../shared/service-urls/index.ts";
import { serviceLinks } from "./service-links.ts";
import { serviceOrigin } from "./studio-platform.ts";
import type { InternalAccount } from "./vscode-types.ts";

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
  const url = new URL(options.configuredUrl || serviceLinks(channel).store);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw new Error("Invalid Store origin");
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
