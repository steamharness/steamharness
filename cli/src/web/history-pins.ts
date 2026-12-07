export interface HistoryPin {
  pinnedAt?: number;
}

function pinTime(item: HistoryPin): number {
  return typeof item.pinnedAt === 'number' && Number.isSafeInteger(item.pinnedAt) && item.pinnedAt > 0 ? item.pinnedAt : 0;
}

export function historyItemPinned(item: HistoryPin): boolean {
  return pinTime(item) > 0;
}

/** Keep equal pins and unpinned rows in their existing history order. */
export function compareHistoryPins(left: HistoryPin, right: HistoryPin): number {
  return pinTime(right) - pinTime(left);
}

export class HistoryUpdates {
  private pending = Promise.resolve();

  run(operation: () => Promise<void>): Promise<void> {
    const update = this.pending.then(operation);
    this.pending = update.catch(() => undefined);
    return update;
  }

  setPinned(find: () => HistoryPin, pinned: boolean, save: () => Promise<void>, changed: () => void): Promise<void> {
    return this.run(async () => {
      const item = find();
      if (historyItemPinned(item) === pinned) return;
      const previous = item.pinnedAt;
      if (pinned) item.pinnedAt = Date.now();
      else delete item.pinnedAt;
      try {
        await save();
      } catch (error) {
        if (previous === undefined) delete item.pinnedAt;
        else item.pinnedAt = previous;
        throw error;
      } finally {
        // An unrelated state update may have already shown the pending pin.
        changed();
      }
    });
  }
}
