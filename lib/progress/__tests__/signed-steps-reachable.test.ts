/**
 * RA-8805 guard. No stub of any progress module.
 *
 * The Claims page commits a step and then asks for a signature. This test
 * joins the three rules that used to be tested apart (who may press, which
 * stage the step lands in, who may sign) and fails when a signed step has
 * no role, among those a signed-in user can hold, that may sign it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { decideAttestAuthority } from "../attest-authority";
import {
  canPerformTransition,
  resolveProgressRole,
  type ProgressRole,
} from "../permissions";
import { SIGNED_STEPS, attestationTypeForStep } from "../signed-steps";
import { TRANSITION_KEYS, nextState, type TransitionKey } from "../state-machine";

const ROOT = process.cwd();
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

// The stage each step starts from, found from the real state machine.
const ALL_STATES = [
  "INTAKE",
  "STABILISATION_ACTIVE",
  "WHS_HOLD",
  "STABILISATION_COMPLETE",
  "SCOPE_DRAFT",
  "SCOPE_APPROVED",
  "DRYING_ACTIVE",
  "VARIATION_REVIEW",
  "DRYING_CERTIFIED",
  "CLOSEOUT",
  "INVOICE_ISSUED",
  "INVOICE_PAID",
  "DISPUTED",
] as const;

// The claim routes resolve a role from these two inputs only
// (app/api/progress/[reportId]/_authority.ts).
const REACHABLE_ROLES: ProgressRole[] = [
  resolveProgressRole({ userRole: "ADMIN" }),
  resolveProgressRole({ userRole: "MANAGER" }),
  resolveProgressRole({ userRole: "USER" }),
  resolveProgressRole({ userRole: "USER", isJuniorTechnician: true }),
];

function edgesOf(key: TransitionKey) {
  return ALL_STATES.flatMap((from) => {
    const to = nextState(from as never, key);
    return to ? [{ from, to }] : [];
  });
}

describe("every signed claim step can be signed by someone (RA-8805)", () => {
  const signedKeys = Object.keys(SIGNED_STEPS) as TransitionKey[];

  it("names the four signed steps, all of them real steps", () => {
    expect(signedKeys.sort()).toEqual(
      [
        "approve_scope",
        "attest_stabilisation",
        "certify_drying",
        "issue_invoice",
      ].sort(),
    );
    for (const k of signedKeys) expect(TRANSITION_KEYS).toContain(k);
  });

  it("the lookup answers only for signed steps", () => {
    expect(attestationTypeForStep("attest_stabilisation")).toBe(
      "TECHNICIAN_SIGN_OFF",
    );
    expect(attestationTypeForStep("approve_scope")).toBe("MANAGER_COUNTERSIGN");
    for (const key of TRANSITION_KEYS) {
      if (!signedKeys.includes(key)) {
        expect(attestationTypeForStep(key)).toBeUndefined();
      }
    }
    // Names every object carries must not read as a signed step.
    expect(attestationTypeForStep("constructor")).toBeUndefined();
    expect(attestationTypeForStep("toString")).toBeUndefined();
  });

  it.each(signedKeys)(
    "%s: a reachable role that may press it may sign it afterwards",
    (key) => {
      const edges = edgesOf(key);
      expect(edges.length).toBeGreaterThan(0);
      for (const { from, to } of edges) {
        const pressers = REACHABLE_ROLES.filter((r) =>
          canPerformTransition(r, from as never, key),
        );
        expect(pressers.length).toBeGreaterThan(0);
        for (const role of pressers) {
          expect(
            decideAttestAuthority({
              role,
              claimProgressId: "cp",
              currentState: to as never,
              transitionId: "t",
              transition: {
                claimProgressId: "cp",
                fromState: from as never,
                transitionKey: key,
              },
            }),
          ).toEqual({ ok: true });
        }
      }
    },
  );

  it("never lets a junior technician sign any step", () => {
    for (const key of TRANSITION_KEYS) {
      for (const { from, to } of edgesOf(key)) {
        expect(
          decideAttestAuthority({
            role: "TECHNICIAN_JUNIOR",
            claimProgressId: "cp",
            currentState: to as never,
            transitionId: "t",
            transition: {
              claimProgressId: "cp",
              fromState: from as never,
              transitionKey: key,
            },
          }).ok,
        ).toBe(false);
      }
    }
  });

  it("signing a step never reaches past the people who may press it", () => {
    const roles: ProgressRole[] = [
      "TECHNICIAN",
      "TECHNICIAN_JUNIOR",
      "MANAGER",
      "ADMIN",
      "ACCOUNTING",
      "CARRIER",
      "EXTERNAL_LAWYER",
    ];
    for (const key of TRANSITION_KEYS) {
      for (const { from, to } of edgesOf(key)) {
        for (const role of roles) {
          const res = decideAttestAuthority({
            role,
            claimProgressId: "cp",
            currentState: to as never,
            transitionId: "t",
            transition: {
              claimProgressId: "cp",
              fromState: from as never,
              transitionKey: key,
            },
          });
          expect(res.ok).toBe(canPerformTransition(role, from as never, key));
        }
      }
    }
  });
});

describe("one owner: the routes and the page do not type the rule (RA-8805)", () => {
  const ROUTES = [
    "app/api/progress/[reportId]/attest/route.ts",
    "app/api/progress/[reportId]/pre-attest/route.ts",
  ];

  it.each(ROUTES)("%s calls the owner and not canAttest", (rel) => {
    const src = read(rel);
    expect(src).toMatch(/authoriseAttestation\(/);
    expect(src).not.toMatch(/\bcanAttest\b/);
    expect(src).not.toMatch(/\bcanPerformTransition\b/);
  });

  it("the claim page reads the signed-step list from its owner", () => {
    const src = read("app/dashboard/claims/[reportId]/page.tsx");
    expect(src).toMatch(/from "@\/lib\/progress\/signed-steps"/);
    expect(src).not.toMatch(/requiresAttestation:\s*true/);
  });
});
