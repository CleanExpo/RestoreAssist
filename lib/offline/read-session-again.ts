/**
 * Opened with no signal, the page is told nobody is signed in, and next-auth
 * never asks again: not on focus, and `update()` does nothing without a
 * session. So nothing saved would be sent, though the sign-in is still good.
 * It does ask again when another tab says the session changed, so say that.
 */
export function readSessionAgain(): void {
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: "nextauth.message",
      newValue: JSON.stringify({ event: "session", data: { trigger: "online" }, timestamp: Math.floor(Date.now() / 1000) }),
    }),
  );
}
