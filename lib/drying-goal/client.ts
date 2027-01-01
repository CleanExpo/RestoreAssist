/**
 * RA-8804 — the one browser owner of the drying-goal calls.
 *
 * Screens import from here and never type the address or the body themselves.
 *
 * There is no "just check the readings" call on purpose. The server marks the
 * goal achieved the moment every reading is dry, so a check sent without the
 * sign-off would leave the job achieved but unsigned, and the claim would stay
 * held until someone signed it.
 */
import { apiErrorMessage } from "@/lib/api-error-message";
import type { AttestedReading, MeasuredAgain } from "@/lib/drying-goal/evidence";
import { CaptureAccountChangedError, sendAs, type CaptureOwner } from "@/lib/offline/account-boundary";

export type { AttestedReading, MeasuredAgain };

export const DRYING_CATEGORIES = ["Category 1", "Category 2", "Category 3"] as const;
export const DRYING_CLASSES = ["Class 1", "Class 2", "Class 3", "Class 4"] as const;

export interface DryingGoal {
  targetCategory: string;
  targetClass: string;
  startedAt: string;
  goalAchieved: boolean;
  goalAchievedAt: string | null;
  totalDryingDays: number | null;
  signedOffBy: string | null;
  signedOffAt: string | null;
  /** False when the readings have changed since the sign-off, or it has none. */
  signOffCurrent: boolean;
  /** Signed before the readings behind a sign-off were kept: no change is known of. */
  signOffUnproven: boolean;
  /** Where the business works: the dates below are its dates, not this device's. */
  timeZone: string;
  /** Names the readings this answer was judged on; sent back when signing. */
  evidenceVersion: string;
  /** The references and latest point readings the sign-off is made on. */
  evidence: AttestedReading[];
  /** What is still to do before a sign-off, in plain words. */
  outstanding: string[];
}

export interface CertifyResult {
  status: "ACHIEVED" | "IN_PROGRESS";
  message: string;
  /** Names the readings a "not yet" answer is about. */
  evidenceVersion?: string;
}

const address = (inspectionId: string) =>
  `/api/inspections/${encodeURIComponent(inspectionId)}/drying-goal`;

/**
 * A save was sent and no readable answer came back, so nobody knows yet
 * whether it was recorded. The screen reads the goal again before saying more.
 */
export class OutcomeUnknownError extends Error {
  constructor() {
    super(
      "The connection dropped before the answer came back, so this may have been saved. Check the drying goal before trying again.",
    );
    this.name = "OutcomeUnknownError";
  }
}

async function call<T>(
  inspectionId: string,
  init: RequestInit,
  fallback: string,
  request: typeof fetch = fetch,
): Promise<T> {
  let res: Response;
  try {
    res = await request(address(inspectionId), init);
  } catch (err) {
    // Refused before anything was recorded, so the outcome is known.
    if (err instanceof CaptureAccountChangedError) {
      throw new Error(
        "Nothing was signed, because we couldn't confirm that the account on this device is still yours. Check the readings and sign again.",
      );
    }
    throw init.method
      ? new OutcomeUnknownError()
      : new Error("No connection. Try again.");
  }
  const data = await res.json().catch(() => null);
  // A cut-off success answers nothing either. Nor does a gateway (502 to 504),
  // even with a readable message: it only says that it lost the server's reply.
  const gateway = res.status >= 502 && res.status <= 504;
  if (init.method && (gateway || (!data && (res.ok || res.status >= 500)))) {
    throw new OutcomeUnknownError();
  }
  if (!res.ok || !data) throw new Error(apiErrorMessage(data) ?? fallback);
  return data as T;
}

const send = (method: "POST" | "PUT", body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

export async function loadDryingGoal(inspectionId: string): Promise<DryingGoal | null> {
  const data = await call<{ dryingGoal: DryingGoal | null }>(
    inspectionId,
    { cache: "no-store" },
    "The drying goal could not be loaded.",
  );
  return data.dryingGoal ?? null;
}

export async function startDryingGoal(
  inspectionId: string,
  input: { targetCategory: string; targetClass: string },
): Promise<void> {
  await call(inspectionId, send("POST", input), "The drying goal could not be started.");
}

/**
 * Asks the server to check every reading and, only if all are dry and they are
 * still the ones named by `evidenceVersion`, sign off. Only sent as `signer`,
 * the person who gave the answers and the tick.
 */
export async function certifyDryingGoal(
  inspectionId: string,
  evidenceVersion: string,
  measuredAgain: MeasuredAgain,
  signer: CaptureOwner,
): Promise<CertifyResult> {
  // The server records the signed-in person; the value only asks for sign-off.
  const data = await call<Partial<CertifyResult>>(
    inspectionId,
    send("PUT", { signedOffBy: true, evidenceVersion, measuredAgain }),
    "Drying could not be certified.",
    sendAs(signer),
  );
  return {
    status: data.status === "ACHIEVED" ? "ACHIEVED" : "IN_PROGRESS",
    message: data.message ?? "",
    evidenceVersion: data.evidenceVersion,
  };
}

/** The one value every area agrees on, or "" so that a person chooses. */
export function agreedOption(
  values: ReadonlyArray<string | null | undefined>,
  options: readonly string[],
): string {
  const picked = new Set(
    values.map((value) => {
      // Only an option's own label ("Class 2") or its bare number.
      const text = value?.trim().toLowerCase();
      return options.find((o) => o.toLowerCase() === text || o.split(" ")[1] === text) ?? "";
    }),
  );
  return picked.size === 1 ? [...picked][0] : "";
}
