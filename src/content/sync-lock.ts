/**
 * Process-wide guard shared by the single-thread path and the bulk queue.
 *
 * The content script has one document and one Gmail session, so a batch and a
 * manual sync must never read/send at the same time. Starting a batch requires
 * that no manual sync is in flight; once a batch owns the lock, the manual
 * path is refused instead of racing it.
 *
 * Manual syncs keep their existing behavior of not de-duplicating themselves
 * (the UI already closes the dropdown while one runs), so the lock only counts
 * them rather than rejecting a second manual run.
 */

let bulkActive = false;
let singleThreadActive = 0;

export function isBulkSyncActive(): boolean {
  return bulkActive;
}

export function isSingleThreadSyncActive(): boolean {
  return singleThreadActive > 0;
}

/** Acquire the batch lock. Returns false when another sync is already running. */
export function tryBeginBulkSync(): boolean {
  if (bulkActive || singleThreadActive > 0) return false;
  bulkActive = true;
  return true;
}

export function endBulkSync(): void {
  bulkActive = false;
}

/** Returns false only while a batch owns the document. */
export function beginSingleThreadSync(): boolean {
  if (bulkActive) return false;
  singleThreadActive += 1;
  return true;
}

export function endSingleThreadSync(): void {
  if (singleThreadActive > 0) singleThreadActive -= 1;
}

/** Test helper: clear both counters without running a sync. */
export function resetSyncLocks(): void {
  bulkActive = false;
  singleThreadActive = 0;
}
