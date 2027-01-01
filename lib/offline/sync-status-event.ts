/** Wake the visible sync badge after a queue changes on this page. */
export const SYNC_QUEUE_CHANGED_EVENT = "restoreassist-sync-queue-changed";
/** The same news for the person's other tabs, which share the saved queue. */
const SYNC_QUEUE_CHANNEL = "restoreassist-sync-queue";
let pending: ReturnType<typeof setTimeout> | null = null;

export function notifySyncQueueChanged(): void {
  if (typeof window === "undefined" || pending) return;
  pending = setTimeout(() => {
    pending = null;
    // The page (or a test's jsdom) can be torn down while this timer waits.
    if (typeof window === "undefined") return;
    window.dispatchEvent(new Event(SYNC_QUEUE_CHANGED_EVENT));
    const channel = openChannel();
    channel?.postMessage(null);
    channel?.close();
  }, 50);
}

/** Null where the browser has no channels, or won't open one. */
function openChannel(): BroadcastChannel | null {
  try {
    return typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(SYNC_QUEUE_CHANNEL);
  } catch {
    return null;
  }
}

/** Calls back when a queue changes in this tab or another. Returns the undo. */
export function onSyncQueueChanged(listener: () => void): () => void {
  const channel = openChannel();
  window.addEventListener(SYNC_QUEUE_CHANGED_EVENT, listener);
  channel?.addEventListener("message", listener);
  return () => {
    window.removeEventListener(SYNC_QUEUE_CHANGED_EVENT, listener);
    channel?.close();
  };
}
