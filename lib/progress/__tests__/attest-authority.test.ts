/**
 * RA-8805: who may sign a claim step. Real permission module, no stub.
 */
import { describe, expect, it, vi } from "vitest";
import {
  authoriseAttestation,
  decideAttestAuthority,
} from "../attest-authority";

const CLAIM = "cp_1";

function stepRow(
  over: Partial<{
    claimProgressId: string;
    fromState: string;
    transitionKey: string;
  }> = {},
) {
  return {
    claimProgressId: CLAIM,
    fromState: "STABILISATION_ACTIVE",
    transitionKey: "attest_stabilisation",
    ...over,
  } as never;
}

describe("decideAttestAuthority: a signature tied to a step", () => {
  it("lets a role that may perform the step sign it after the claim has moved on", () => {
    for (const role of ["TECHNICIAN", "MANAGER", "ADMIN"] as const) {
      expect(
        decideAttestAuthority({
          role,
          claimProgressId: CLAIM,
          currentState: "STABILISATION_COMPLETE",
          transitionId: "t_1",
          transition: stepRow(),
        }),
      ).toEqual({ ok: true });
    }
  });

  it("refuses a junior technician with 403", () => {
    const res = decideAttestAuthority({
      role: "TECHNICIAN_JUNIOR",
      claimProgressId: CLAIM,
      currentState: "STABILISATION_COMPLETE",
      transitionId: "t_1",
      transition: stepRow(),
    });
    expect(res).toMatchObject({ ok: false, status: 403 });
  });

  it("refuses a role that may not perform the step with 403", () => {
    // approve_scope is MANAGER, ADMIN or CARRIER: a technician may not.
    const res = decideAttestAuthority({
      role: "TECHNICIAN",
      claimProgressId: CLAIM,
      currentState: "SCOPE_APPROVED",
      transitionId: "t_2",
      transition: stepRow({
        fromState: "SCOPE_DRAFT",
        transitionKey: "approve_scope",
      }),
    });
    expect(res).toMatchObject({ ok: false, status: 403 });
    if (!res.ok) expect(res.message).toContain("approve_scope");
  });

  it("refuses a step that belongs to another claim with 400", () => {
    const res = decideAttestAuthority({
      role: "ADMIN",
      claimProgressId: CLAIM,
      currentState: "STABILISATION_COMPLETE",
      transitionId: "t_other",
      transition: stepRow({ claimProgressId: "cp_other" }),
    });
    expect(res).toEqual({
      ok: false,
      status: 400,
      message: "transitionId does not belong to this claim",
    });
  });

  it("refuses a step id that matches no row with 400", () => {
    const res = decideAttestAuthority({
      role: "ADMIN",
      claimProgressId: CLAIM,
      currentState: "STABILISATION_COMPLETE",
      transitionId: "t_missing",
      transition: null,
    });
    expect(res).toMatchObject({ ok: false, status: 400 });
  });

  it("refuses a row whose step name is not a known step", () => {
    const res = decideAttestAuthority({
      role: "ADMIN",
      claimProgressId: CLAIM,
      currentState: "STABILISATION_COMPLETE",
      transitionId: "t_bad",
      transition: stepRow({ transitionKey: "not_a_step" }),
    });
    expect(res).toMatchObject({ ok: false, status: 403 });
  });
});

describe("decideAttestAuthority: a signature with no step keeps the stage rule", () => {
  it("allows a manager in a stage that carries the sign permission", () => {
    expect(
      decideAttestAuthority({
        role: "MANAGER",
        claimProgressId: CLAIM,
        currentState: "DRYING_ACTIVE",
        transitionId: null,
        transition: null,
      }),
    ).toEqual({ ok: true });
  });

  it("refuses in a stage without the sign permission, with the old message", () => {
    expect(
      decideAttestAuthority({
        role: "ADMIN",
        claimProgressId: CLAIM,
        currentState: "STABILISATION_COMPLETE",
        transitionId: undefined,
        transition: null,
      }),
    ).toEqual({
      ok: false,
      status: 403,
      message: "Role ADMIN cannot attest in state STABILISATION_COMPLETE",
    });
  });
});

describe("authoriseAttestation: loads the step, then decides", () => {
  it("reads the step by id and allows a signer who may perform it", async () => {
    const findUnique = vi.fn(async () => stepRow());
    const res = await authoriseAttestation(
      { progressTransition: { findUnique } } as never,
      {
        role: "TECHNICIAN",
        claimProgressId: CLAIM,
        currentState: "STABILISATION_COMPLETE",
        transitionId: "t_1",
      },
    );
    expect(res).toEqual({ ok: true });
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: "t_1" },
      select: { claimProgressId: true, fromState: true, transitionKey: true },
    });
  });

  it("does not read the database when no step id is sent", async () => {
    const findUnique = vi.fn();
    const res = await authoriseAttestation(
      { progressTransition: { findUnique } } as never,
      {
        role: "ADMIN",
        claimProgressId: CLAIM,
        currentState: "STABILISATION_COMPLETE",
        transitionId: null,
      },
    );
    expect(res).toMatchObject({ ok: false, status: 403 });
    expect(findUnique).not.toHaveBeenCalled();
  });

  it("refuses with 400 when the row is not found", async () => {
    const res = await authoriseAttestation(
      { progressTransition: { findUnique: vi.fn(async () => null) } } as never,
      {
        role: "ADMIN",
        claimProgressId: CLAIM,
        currentState: "STABILISATION_COMPLETE",
        transitionId: "t_gone",
      },
    );
    expect(res).toMatchObject({ ok: false, status: 400 });
  });
});
