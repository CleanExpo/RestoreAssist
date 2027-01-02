"use client";

import { useSyncExternalStore } from "react";

const never = () => () => {};
const format = (at: string, timeZone?: string) =>
  new Date(at).toLocaleDateString("en-AU", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone,
  });

/**
 * The day of a moment where the reader is. The server doesn't know where that
 * is, so what it sends says UTC until the browser puts its own day there.
 */
export function LocalDate({ at }: { at: string }) {
  const shown = useSyncExternalStore(
    never,
    () => format(at),
    () => `${format(at, "UTC")} (UTC)`,
  );
  return <time dateTime={at}>{shown}</time>;
}
