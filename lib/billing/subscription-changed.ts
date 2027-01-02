/**
 * Said in the browser when the subscription was changed, so that what else
 * shows it asks again: in this tab, and in the others that are open.
 */
const NAME = "subscription-changed";

/** "resumed": it was taken up again, so nothing may say any longer that it ends. */
export type SubscriptionChange = "resumed" | "changed";

export function subscriptionChanged(what: SubscriptionChange = "changed"): void {
  window.dispatchEvent(new CustomEvent(NAME, { detail: what }));
  try {
    // Only the other tabs hear this one. It has to differ from the last.
    window.localStorage.setItem(NAME, `${what}:${Date.now()}:${Math.random()}`);
  } catch {
    // Storage can be turned off. This tab was told.
  }
}

export function onSubscriptionChanged(tell: (what: SubscriptionChange) => void): () => void {
  const here = (event: Event) => tell((event as CustomEvent<SubscriptionChange>).detail);
  const elsewhere = (event: StorageEvent) => {
    if (event.key !== NAME || !event.newValue) return;
    tell(event.newValue.startsWith("resumed:") ? "resumed" : "changed");
  };
  window.addEventListener(NAME, here);
  window.addEventListener("storage", elsewhere);
  return () => {
    window.removeEventListener(NAME, here);
    window.removeEventListener("storage", elsewhere);
  };
}
