import { KanbanPreview } from './kanban-preview';
import type { KanbanController } from './kanban-controller';
import type { Project } from './workflow-types';
import { projectError } from '@steamharness/project-manifest';

type Asset = { content: string; headers: Record<string, string> };
export type BoardAssetReader = (path: string, frame: boolean) => Promise<Asset | undefined>;

/** Bounded leases. Every dependent asset is re-authorized by the target, not served from a source cache. */
export class EntryBoards {
  private readonly tickets = new Map<string, { nonce: string; expires: number }>();
  ticket(nonce: string) {
    for (const [key, value] of this.tickets) if (value.expires <= Date.now()) this.tickets.delete(key);
    if (this.tickets.size >= 64) throw projectError('PROJECT_HOST_UNAVAILABLE');
    const id = crypto.randomUUID();
    this.tickets.set(id, { nonce, expires: Date.now() + 30000 });
    return id;
  }
  redeem(id: string, nonce: string) {
    const ticket = this.tickets.get(id);
    this.tickets.delete(id);
    return ticket && ticket.nonce === nonce && ticket.expires > Date.now();
  }
  private readonly leases = new Map<string, { expires: number; read: BoardAssetReader; binding?: string }>();
  private expire() {
    for (const [id, lease] of this.leases) if (lease.expires <= Date.now()) this.leases.delete(id);
  }
  bind(nonce: string, read: BoardAssetReader, binding?: string) {
    this.expire();
    if (this.leases.size >= 64) this.leases.delete(this.leases.keys().next().value!);
    this.leases.set(nonce, { expires: Date.now() + 120000, read, binding });
  }
  create(project: Project, controller: KanbanController, binding?: string) {
    const generation = controller.preview;
    // A mount grant never exports target configuration, user settings or history.
    const board = new KanbanPreview(
      project.folderPath,
      project.kanban!,
      () => (binding ? { id: '', name: '', params: {} } : controller.configuration()),
      undefined,
      undefined,
      true
    );
    this.bind(
      board.nonce,
      async (path, frame) => {
        if (generation !== controller.preview) throw projectError('PROJECT_BINDING_CHANGED');
        const asset = await board.asset(new URL(path, 'http://localhost'), frame);
        if (!asset || generation !== controller.preview) return;
        return { content: Buffer.from(asset.content).toString('base64'), headers: asset.headers };
      },
      binding
    );
    return { nonce: board.nonce, path: board.url };
  }
  async read(path: string, frame: boolean, binding?: string) {
    this.expire();
    const nonce = /^\/kanban\/([\w-]{32})\//.exec(path)?.[1];
    const lease = nonce && this.leases.get(nonce);
    if (lease && lease.binding === binding) return lease.read(path, frame);
  }
  async asset(url: URL, frame: boolean) {
    const asset = await this.read(url.pathname, frame);
    if (asset) return { content: Buffer.from(asset.content, 'base64'), headers: asset.headers };
  }
}
