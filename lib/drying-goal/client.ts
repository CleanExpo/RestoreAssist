/**
 * RA-8804 — the one browser owner of the drying-goal calls.
 *
 * Screens import from here and never type the address or the body themselves.
 *
 * There is no "just check the readings" call on purpose. The server marks the
 * goal achieved the moment every reading is dry, and it never adds a sign-off
 * later. A check sent without the sign-off would leave the job achieved but
 * unsigned, and the claim could then never pass "Certify drying".
 */
import { apiErrorMessage } from "@/lib/api-error-message";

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
}

export interface FailingReading {
  location: string;
  surfaceType: string;
  moistureLevel: number;
  target: number;
}

export interface CertifyResult {
  status: "ACHIEVED" | "IN_PROGRESS";
  message: string;
  failingReadings: FailingReading[];
}

const address = (inspectionId: string) =>
  `/api/inspections/${encodeURIComponent(inspectionId)}/drying-goal`;

async function call<T>(
  inspectionId: string,
  init: RequestInit | undefined,
  fallback: string,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(address(inspectionId), init);
  } catch {
    throw new Error("No connection. Nothing was changed; try again.");
  }
  const data = await res.json().catch(() => null);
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

/** Asks the server to check every reading and, only if all are dry, sign off. */
export async function certifyDryingGoal(inspectionId: string): Promise<CertifyResult> {
  // The server records the signed-in person; the value only asks for sign-off.
  const data = await call<Partial<CertifyResult>>(
    inspectionId,
    send("PUT", { signedOffBy: true }),
    "Drying could not be certified.",
  );
  return {
    status: data.status === "ACHIEVED" ? "ACHIEVED" : "IN_PROGRESS",
    message: data.message ?? "",
    failingReadings: data.failingReadings ?? [],
  };
}

/** The one value every area agrees on, or "" so that a person chooses. */
export function agreedOption(
  values: ReadonlyArray<string | null | undefined>,
  options: readonly string[],
): string {
  const picked = new Set(
    values.map((value) => {
      const digit = value?.match(/[1-4]/)?.[0];
      return options.find((option) => digit && option.endsWith(` ${digit}`)) ?? "";
    }),
  );
  return picked.size === 1 ? [...picked][0] : "";
}
