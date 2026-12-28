"use client";

import { useSyncExternalStore } from "react";
import { DEVICE_IDENTITY_TTL_MS } from "@/lib/offline/device-identity";

/**
 * How long since the server last named the person on this page (RA-9325).
 *
 * A page now stays open with no signal, so it needs the limit a fresh start has:
 * after 12 hours nobody may read it or start work on it until the server has
 * named them again. What they typed stays where it is, out of sight.
 */
let namedAt: number | null = null;
const listeners = new Set<() => void>();
const tell = () => listeners.forEach((listener) => listener());

export function noteAccountNamed(at: number | null = Date.now()): void {
  namedAt = at;
  tell();
}

export const accountNamedAt = () => namedAt;

const tooLongAgo = () => namedAt !== null && Date.now() - namedAt >= DEVICE_IDENTITY_TTL_MS;

function subscribe(listener: () => void) {
  listeners.add(listener);
  // A phone that slept through the limit is checked as it wakes.
  const timer = setInterval(listener, 60_000);
  document.addEventListener("visibilitychange", listener);
  return () => {
    listeners.delete(listener);
    clearInterval(timer);
    document.removeEventListener("visibilitychange", listener);
  };
}

export function useNamedTooLongAgo(): boolean {
  return useSyncExternalStore(subscribe, tooLongAgo, () => false);
}
