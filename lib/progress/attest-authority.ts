/**
 * Who may sign on a claim. One owner (RA-8805): `pre-attest` and `attest`
 * both call `authoriseAttestation`; neither route types the rule.
 *
 * Why this exists. The Claims page commits a step first and asks for the
 * signature second. Both routes used to ask "may this role sign in the
 * claim's CURRENT stage", and by then the current stage was the one AFTER
 * the step, where no role a signed-in user can hold has the sign
 * permission. Every signature was refused with 403.
 *
 * The rule:
 *
 *  - A signature tied to a step (a `transitionId` is sent). The step must
 *    belong to this claim, and the signer's role must be allowed to
 *    perform that step from the stage the step started in. So the people
 *    who may press a step may sign it, and no one else. A junior
 *    technician can never sign (`canPerformTransition` refuses them).
 *
 *  - A signature with no step. Unchanged: the role needs the sign
 *    permission in the claim's current stage (`canAttest`).
 */

import type { ClaimState, PrismaClient } from "@prisma/client";
import {
  canAttest,
  canPerformTransition,
  type ProgressRole,
} from "./permissions";
import { TRANSITION_KEYS, type TransitionKey } from "./state-machine";

export interface SignableTransition {
  claimProgressId: string;
  fromState: ClaimState;
  transitionKey: string;
}

export type AttestAuthorityResult =
  | { ok: true }
  | { ok: false; status: 400 | 403; message: string };

function isTransitionKey(key: string): key is TransitionKey {
  return (TRANSITION_KEYS as readonly string[]).includes(key);
}

/**
 * The decision, with the step row already loaded. Pure, so the guard test
 * can run it over every step and role without a database.
 */
export function decideAttestAuthority(args: {
  role: ProgressRole;
  claimProgressId: string;
  currentState: ClaimState;
  transitionId?: string | null;
  transition: SignableTransition | null;
}): AttestAuthorityResult {
  // An empty id is a wrong id, not a missing one: it is looked up and refused.
  if (args.transitionId == null) {
    if (canAttest(args.role, args.currentState)) return { ok: true };
    return {
      ok: false,
      status: 403,
      message: `Role ${args.role} cannot attest in state ${args.currentState}`,
    };
  }

  const step = args.transition;
  if (!step || step.claimProgressId !== args.claimProgressId) {
    // Same answer for "no such step" and "another claim's step", so the
    // reply does not reveal whether an id exists on another claim.
    return {
      ok: false,
      status: 400,
      message: "transitionId does not belong to this claim",
    };
  }

  if (
    isTransitionKey(step.transitionKey) &&
    canPerformTransition(args.role, step.fromState, step.transitionKey)
  ) {
    return { ok: true };
  }
  return {
    ok: false,
    status: 403,
    message: `Role ${args.role} cannot sign step ${step.transitionKey}`,
  };
}

type Db = Pick<PrismaClient, "progressTransition">;

/**
 * Load the step (when one is named) and decide. This is the only function
 * the signing routes call.
 */
export async function authoriseAttestation(
  db: Db,
  args: {
    role: ProgressRole;
    claimProgressId: string;
    currentState: ClaimState;
    transitionId?: string | null;
  },
): Promise<AttestAuthorityResult> {
  const transition =
    args.transitionId == null
      ? null
      : await db.progressTransition.findUnique({
          where: { id: args.transitionId },
          select: { claimProgressId: true, fromState: true, transitionKey: true },
        });
  return decideAttestAuthority({ ...args, transition });
}
