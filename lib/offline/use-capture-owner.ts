"use client";

import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import {
  OFFLINE_CONTEXT_EVENT,
  beginCapture,
  isSameSignIn,
  type CaptureOwner,
} from "./account-boundary";

function onAccountChange(changed: () => void) {
  window.addEventListener(OFFLINE_CONTEXT_EVENT, changed);
  return () => window.removeEventListener(OFFLINE_CONTEXT_EVENT, changed);
}

/**
 * RA-7968 - is the draft on this screen someone else's? One unsent draft holds
 * one person's work, so while this is true the screen must take no edits: wrap
 * its fields in DraftAuthorLock. It turns false again when that person is back.
 */
export function useDraftIsSomeoneElses(author: () => CaptureOwner | null): boolean {
  const read = () => {
    const capture = author();
    return capture !== null && !isSameSignIn(capture);
  };
  return useSyncExternalStore(onAccountChange, read, () => false);
}

/**
 * RA-7968 - whose entry is on this screen. Pass whether the form holds anything:
 * the account is fixed at the first edit, however it was made, and let go when
 * the form is cleared. Read it with `captureOwner` when saving, and pass
 * `someoneElses` to DraftAuthorLock.
 */
export function useCaptureOwner(hasEntry: boolean): {
  captureOwner: () => CaptureOwner;
  someoneElses: boolean;
} {
  const held = useRef<CaptureOwner | null>(null);
  useLayoutEffect(() => {
    held.current = hasEntry ? (held.current ?? beginCapture()) : null;
  }, [hasEntry]);
  const captureOwner = useCallback(() => held.current ?? beginCapture(), []);
  const someoneElses = useDraftIsSomeoneElses(() => held.current);
  return { captureOwner, someoneElses };
}
