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

/**
 * The live process, reached only through `process.on`. One stable object, so
 * the install-once check holds across calls. Handing `process` itself over as
 * a value would let env reads hide from the .env.example coverage scan
 * (RA-7477), which fails closed on that shape.
 */
const liveProcess: ProcessLike = {
  on: (event, listener) =>
    process.on(event as "unhandledRejection", listener as () => void),
};

function nodeProcess(): ProcessLike | null {
  if (typeof process === "undefined" || typeof process.on !== "function") {
    return null;
  }
  return liveProcess;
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