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
 * one person's work, so while this is true the screen must take no edits and must
 * not throw the draft away: wrap its fields in DraftAuthorLock, and disable every
 * Cancel, Clear and Retake. Save, Retry and Save a copy stay open, because they
 * keep it. It turns false again when that person is back.
 */
export function useDraftIsSomeoneElses(author: () => CaptureOwner | null): boolean {
  const read = () => {
    const capture = author();
    return capture !== null && !isSameSignIn(capture);
  };
  return useSyncExternalStore(onAccountChange, read, () => false);
}

/**
 * RA-7968 - whose entry is on this screen. The account is fixed at the first
 * edit and let go by `release`, so call that wherever the form is emptied.
 *
 * Give `onEdit` and `someoneElses` to the DraftAuthorLock around the fields: it
 * sees every edit made inside it, so no form has to list which fields count.
 * `hasEntry` is for values that arrive without a touch, such as a meter reading.
 */
export function useCaptureOwner(hasEntry: boolean): {
  captureOwner: () => CaptureOwner;
  someoneElses: boolean;
  onEdit: () => void;
  release: () => void;
} {
  const held = useRef<CaptureOwner | null>(null);
  const edited = useRef(false);
  useLayoutEffect(() => {
    held.current = hasEntry || edited.current ? (held.current ?? beginCapture()) : null;
  }, [hasEntry]);
  const onEdit = useCallback(() => {
    edited.current = true;
    held.current ??= beginCapture();
  }, []);
  const release = useCallback(() => {
    edited.current = false;
    held.current = null;
  }, []);
  const captureOwner = useCallback(() => held.current ?? beginCapture(), []);
  const someoneElses = useDraftIsSomeoneElses(() => held.current);
  return { captureOwner, someoneElses, onEdit, release };
}
