import type { Controller } from './workflow-controller';
import type { WorkflowHistory } from './workflow-history';
import { t } from './localization';

/** Studio can open the same storage from several CLI processes. Never write a stale snapshot. */
export class StudioHistoryAccess {
  private pending: Promise<unknown> = Promise.resolve();

  constructor(private readonly history: WorkflowHistory, private readonly controller: Controller,
    private readonly available: () => boolean, private readonly changed: () => void, private readonly terminalHost = false) {}

  async refresh(): Promise<void> { await this.run('read', () => undefined); }

  run<T>(mode: 'read' | 'write' | 'schedule', action: () => T | Promise<T>): Promise<T> {
    const operation = this.pending.then(async () => {
      try {
        if (!this.available()) {
          if (mode === 'write') throw new Error(t('Workflow workspace has closed.'));
          return await action();
        }
        if (mode === 'write') {
          const saved = await this.history.prepareWrite();
          if (saved) this.controller.replace(saved, { preserveSelection: true });
        } else if (mode === 'read') {
          await this.releaseIdle();
          if (!this.history.ownsHistory) {
            const saved = await this.history.readChanged();
            if (saved && this.available()) {
              this.controller.replace(saved, { observing: true, preserveSelection: true });
              this.changed();
            }
            if (this.terminalHost && this.available() && this.controller.runs.some(run=>run.entryRequest && run.status==='running')) {
              await this.reconcileWorker();
            }
          }
        }
        return await action();
      } finally { await this.releaseIdle(); }
    });
    this.pending = operation.catch(() => undefined);
    return operation;
  }

  /** A crashed terminal host leaves a running journal entry, but never a live writer lease. */
  private async reconcileWorker() {
    try {
      const saved=await this.history.prepareWrite();
      if (!saved || !this.available()) return;
      const interrupted=saved.runs.some(run=>run.entryRequest && run.status==='running');
      this.controller.replace(saved,{observing:!interrupted,preserveSelection:true});
      if (interrupted) await this.controller.persist();
      this.changed();
    } catch (error) {
      if ((error as {code?:string}).code!=='RUNTIME_STORAGE_OWNER_CONFLICT') throw error;
    }
  }

  private async releaseIdle(): Promise<void> {
    if (!this.history.ownsHistory) return;
    // All runs share a writer. Never hand off a paused dependency while another run is executing.
    const occupied = this.controller.occupiedRuns;
    const handoff = occupied.length > 0 && occupied.every(run => run.status === 'waiting_for_input'
      && (this.terminalHost || !!run.entryRequest?.bindingId) && !this.controller.isExecuting(run.id));
    if (!this.controller.running || handoff) await this.history.release();
  }
}
