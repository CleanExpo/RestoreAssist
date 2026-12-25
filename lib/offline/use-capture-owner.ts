"use client";

import { useCallback, useLayoutEffect, useRef } from "react";
import { beginCapture, type CaptureOwner } from "./account-boundary";

/**
 * RA-7968 - whose entry is on this screen. Pass whether the form holds anything:
 * the account is fixed at the first edit, however it was made, and let go when
 * the form is cleared. Read it with the returned function when saving.
 */
export function useCaptureOwner(hasEntry: boolean): () => CaptureOwner {
  const held = useRef<CaptureOwner | null>(null);
  useLayoutEffect(() => {
    held.current = hasEntry ? (held.current ?? beginCapture()) : null;
  }, [hasEntry]);
  return useCallback(() => held.current ?? beginCapture(), []);
}
