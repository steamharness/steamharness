import type { InternalLayerHost } from "./vscode-types.ts";
import { selectedStoreServer } from "./store.ts";
import { storeDeveloperName } from "../store-developer.mts";

interface PublicListing {
  title: string;
  developerName?: string;
  projectCard: unknown;
  avatarUrl?: string;
  backgroundUrl?: string;
  backgroundColor?: string;
}

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
function mediaId(value?: string): string | undefined {
  const id = value?.match(/^\/api\/store\/media\/([^/]+)$/)?.[1];
  return id && uuid.test(id) ? id : undefined;
}

export function registerStorePresentation({
  context,
  vscode,
  account,
}: Pick<InternalLayerHost, "context" | "vscode" | "account">) {
  const media = new Map<string, Promise<string | undefined>>();
  let cachedBytes = 0;
  async function readMedia(key: string) {
    if (!uuid.test(key)) return undefined;
    const url = `${selectedStoreServer(account)}/api/store/media/${key}`;
    const existing = media.get(url);
    if (existing) return existing;
    const pending = (async () => {
      const res = await fetch(url, {
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      const type = res.headers.get("content-type")?.split(";")[0];
      if (
        !res.ok ||
        !type ||
        !["image/png", "image/jpeg", "image/webp"].includes(type) ||
        Number(res.headers.get("content-length")) > 5 * 1024 * 1024
      )
        return undefined;
      const bytes = Buffer.from(await res.arrayBuffer());
      if (!bytes.length || bytes.length > 5 * 1024 * 1024) return undefined;
      const uri = `data:${type};base64,${bytes.toString("base64")}`;
      cachedBytes += uri.length;
      if (cachedBytes > 20 * 1024 * 1024) {
        media.clear();
        cachedBytes = 0;
      }
      return uri;
    })().catch(() => undefined);
    media.set(url, pending);
    if (!(await pending) && media.get(url) === pending) media.delete(url);
    return pending;
  }
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "studio.internalReadPublishedArtwork",
      (_key: unknown) =>
        typeof _key === "string" ? readMedia(_key) : undefined,
    ),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "studio.internalReadListingAppearance",
      async (input: unknown) => {
        if (!Array.isArray(input)) return {};
        const ids = [
          ...new Set(
            input.filter(
              (id): id is string => typeof id === "string" && uuid.test(id),
            ),
          ),
        ];
        const result: Record<string, PublicListing & { coverKey?: string }> =
          {};
        const server = selectedStoreServer(account);
        for (let i = 0; i < ids.length; i += 100) {
          const batch = ids.slice(i, i + 100);
          const res = await fetch(
            `${server}/api/store/presentations?ids=${batch.join(",")}`,
            { redirect: "error", signal: AbortSignal.timeout(4500) },
          );
          if (!res.ok) return undefined;
          const body = (await res.json()) as {
            data?: Record<string, PublicListing>;
          };
          if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data)) return undefined;
          const matching = batch.filter(
            (id) =>
              typeof body.data?.[id]?.title === "string" &&
              body.data[id].title.trim(),
          );
          await Promise.all(
            Array.from({ length: Math.min(4, matching.length) }, async () => {
              for (let id = matching.pop(); id; id = matching.pop()) {
                const listing = body.data![id];
                const avatarKey = mediaId(listing.avatarUrl);
                const avatarUrl = avatarKey
                  ? await readMedia(avatarKey)
                  : undefined;
                result[id] = {
                  title: listing.title,
                  developerName: storeDeveloperName(listing.developerName),
                  projectCard: listing.projectCard,
                  avatarUrl,
                  backgroundColor: listing.backgroundColor,
                  coverKey: mediaId(listing.backgroundUrl),
                };
              }
            }),
          );
        }
        return server === selectedStoreServer(account) ? result : undefined;
      },
    ),
  );
  return async (value: string | undefined) => {
    const id = mediaId(value);
    return id ? readMedia(id) : undefined;
  };
}
