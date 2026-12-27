import type { StartRecommendationsProvider, StartRecommendation } from "../start-page-recommendations-types.ts";
import { normalizeServiceChannel } from "../../../../../shared/service-urls/index.ts";
import { serviceLinks } from "./service-links.ts";
import { storeUrl } from "./store.ts";
import { storeDeveloperName } from "../store-developer.mts";

const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
export function createStoreRecommendationsProvider(options: {
  serverUrl: () => string | undefined;
  language: string;
  readAvatar?: (url: string | undefined) => Promise<string | undefined>;
  open: (url: string) => unknown;
  fetch?: typeof fetch;
  now?: () => number;
}): StartRecommendationsProvider {
  const zh = options.language.toLowerCase().startsWith("zh");
  let cache: { key: string; until: number; items: StartRecommendation[] } | undefined;
  const server = () => {
    const channel = normalizeServiceChannel(process.env.STEAMHARNESS_SERVICE_CHANNEL) ?? "main";
    const url = new URL(options.serverUrl() || serviceLinks(channel).server);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("Invalid recommendation server");
    return url.toString().replace(/\/$/, "");
  };
  return {
    id: "store-recommendations",
    title: zh ? "商店推荐应用" : "Recommended Store Apps",
    openLabel: zh ? "查看应用" : "View App",
    browseLabel: zh ? "浏览商店" : "Browse Store",
    loadingMessage: zh ? "正在加载推荐应用…" : "Loading recommended apps…",
    emptyMessage: zh ? "暂无推荐应用，可前往商店浏览。" : "No recommended apps yet. Browse Store to explore apps.",
    unavailableMessage: zh ? "推荐应用暂时无法加载，可重试刷新或浏览商店。" : "Recommended apps are unavailable. Refresh or browse Store.",
    contextKey: server,
    async load(signal, request) {
      signal.throwIfAborted();
      const key = server(), now = (options.now ?? Date.now)();
      if (!request?.force && cache?.key === key && cache.until > now) return { items: cache.items };
      const response = await (options.fetch ?? fetch)(`${key}/api/store/recommendations?limit=6`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      });
      if (!response.ok) throw new Error("Recommendations unavailable");
      const result = await response.json() as { errCode?: unknown; data?: { items?: unknown[] } };
      if (result?.errCode !== 0 || !Array.isArray(result.data?.items)) throw new Error("Invalid recommendations");
      const items: StartRecommendation[] = [];
      for (const raw of result.data.items.slice(0, 20)) {
        if (!raw || typeof raw !== "object") continue;
        const item = raw as Record<string, unknown>;
        if (!item || typeof item.id !== "string" || !UUID.test(item.id) || typeof item.title !== "string" || !item.title.trim()
          || !Array.isArray(item.entries) || typeof item.defaultEntry !== "string") continue;
        const entry = item.entries.find((entry: { entryId?: unknown }) => entry?.entryId === item.defaultEntry);
        if (!entry || !["workflow", "bot", "kanban"].includes(entry.type)) continue;
        items.push({ id: item.id, name: item.title.slice(0, 120),
          developerName: storeDeveloperName(item.developerName),
          description: typeof item.description === "string" ? item.description.slice(0, 280) : "",
          version: typeof item.version === "string" ? item.version.slice(0, 64) : undefined,
          avatarUrl: await options.readAvatar?.(typeof item.avatarUrl === "string" ? item.avatarUrl : undefined),
          projectType: item.entries.length > 1 ? "aggregate" : entry.type, projectCard: item.projectCard });
      }
      signal.throwIfAborted();
      if (key !== server()) throw new Error("Recommendation server changed");
      cache = { key, until: now + 30_000, items: items.slice(0, 6) };
      return { items: cache.items };
    },
    open(id) {
      if (id !== undefined && (!UUID.test(id) || cache?.key !== server() || !cache.items.some(item => item.id === id))) return;
      const url = new URL(storeUrl({ serverUrl: server(), configuredUrl: process.env.STEAMHARNESS_STUDIO_INTERNAL_STORE_URL }));
      if (id) url.pathname = `/projects/${id}`;
      return options.open(url.toString());
    },
  };
}
