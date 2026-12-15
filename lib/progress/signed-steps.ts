/**
 * The claim steps that need a signature, and the kind of signature each
 * one takes. One owner (RA-8805): the Claims page reads this to decide
 * which buttons open the signature pad, and the guard test
 * `__tests__/signed-steps-reachable.test.ts` reads it to prove that every
 * step named here can be signed by a role a signed-in user can hold.
 */

import type { TransitionKey } from "./state-machine";

export type StepAttestationType = "TECHNICIAN_SIGN_OFF" | "MANAGER_COUNTERSIGN";

export const SIGNED_STEPS: Partial<Record<TransitionKey, StepAttestationType>> =
  {
    attest_stabilisation: "TECHNICIAN_SIGN_OFF",
    approve_scope: "MANAGER_COUNTERSIGN",
    certify_drying: "TECHNICIAN_SIGN_OFF",
    issue_invoice: "MANAGER_COUNTERSIGN",
  };

/** The signature a step takes, or undefined when the step is not signed. */
export function attestationTypeForStep(
  key: string,
): StepAttestationType | undefined {
  return Object.prototype.hasOwnProperty.call(SIGNED_STEPS, key)
    ? SIGNED_STEPS[key as TransitionKey]
    : undefined;
}
