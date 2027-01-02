/** Said in the browser when the subscription was changed, so that what else shows it asks again. */
const NAME = "subscription-changed";

export const subscriptionChanged = () => window.dispatchEvent(new Event(NAME));

export function onSubscriptionChanged(ask: () => void): () => void {
  window.addEventListener(NAME, ask);
  return () => window.removeEventListener(NAME, ask);
}
