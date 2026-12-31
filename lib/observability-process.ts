/**
 * Node-only process boundary handlers. Kept out of lib/observability.ts so
 * instrumentation and Edge runtimes never statically bundle process.on.
 */

import "server-only";

import { reportError } from "@/lib/observability-report";

interface ProcessLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

const installedOn = new WeakSet<object>();

function nodeProcess(): ProcessLike | null {
  if (typeof process === "undefined" || typeof process.on !== "function") {
    return null;
  }
  return process as unknown as ProcessLike;
}

/**
 * Process-level boundary: a rejected promise nobody awaited, or an exception
 * that is about to end the process, becomes one structured [error] line
 * instead of reaching only the raw console. Installs once per process.
 */
export function installProcessErrorHandlers(
  proc: ProcessLike | null = nodeProcess(),
): void {
  if (!proc) return;
  if (installedOn.has(proc)) return;
  installedOn.add(proc);
  proc.on("unhandledRejection", (reason) => {
    reportError(reason, { stage: "unhandledRejection" });
  });
  proc.on("uncaughtExceptionMonitor", (error, origin) => {
    reportError(error, { stage: String(origin ?? "uncaughtException") });
  });
}