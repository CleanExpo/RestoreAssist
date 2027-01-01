/**
 * RA-8808: a serious safety incident holds the claim until it is CLOSED.
 *
 * Every step below used to ask only for status OPEN, so moving a CRITICAL
 * incident to "Under Review" or "Requires Escalation" let the claim through.
 * The fake database applies the real `where` the guard sends.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  attestStabilisationGuard,
  whsClearedGuard,
  whsIncidentRaisedGuard,
} from "../stabilisation";
import { initiateCloseoutGuard } from "../invoice";
import { closeClaimGuard } from "../dispute";
import type { GuardContext, GuardFn } from "../types";
import { guardFor } from "..";
import { signedDrying } from "./signed-drying";
import { TRANSITION_KEYS } from "../../state-machine";
import { INCIDENT_CHECKED_STEPS } from "../../service";

type Incident = {
  id: string;
  inspectionId: string;
  severity: string;
  status: string;
};
type Where = {
  inspectionId: string;
  severity: { in: string[] };
  status: string | { not: string };
};

const ctx: GuardContext = {
  claimProgressId: "cp_1",
  reportId: "r_1",
  inspectionId: "i_1",
  fromState: "STABILISATION_ACTIVE",
  toState: "STABILISATION_COMPLETE",
  key: "attest_stabilisation",
};

function db(incidents: Incident[]) {
  const select = ({ where }: { where: Where }) =>
    incidents.filter(
      (row) =>
        row.inspectionId === where.inspectionId &&
        where.severity.in.includes(row.severity) &&
        (typeof where.status === "string"
          ? row.status === where.status
          : row.status !== where.status.not),
    );
  return {
    ...signedDrying(),
    wHSIncident: {
      findMany: async (args: { where: Where }) => select(args),
      count: async (args: { where: Where }) => select(args).length,
    },
    scopeVariation: { findMany: async () => [], count: async () => 0 },
    inspection: { findUnique: async () => ({ claimType: "WATER" }) },
    fireSmokeDamageAssessment: { findFirst: async () => null },
    makeSafeAction: {
      findMany: async () =>
        [
          "power_isolated",
          "gas_isolated",
          "mould_containment",
          "water_stopped",
          "occupant_briefing",
        ].map((action) => ({
          id: action,
          action,
          completed: true,
          applicable: true,
        })),
    },
    swmsDraft: { findFirst: async () => ({ id: "s", signedAt: new Date() }) },
    inspectionPhoto: { count: async () => 1 },
    invoice: {
      findMany: async () => [
        {
          id: "inv_1",
          invoiceNumber: "INV-1",
          status: "PAID",
          subtotalExGST: 100,
          gstAmount: 10,
          totalIncGST: 110,
          amountDue: 0,
        },
      ],
    },
    invoicePayment: { findMany: async () => [{ invoiceId: "inv_1" }], findFirst: async () => null },
  };
}

const incident = (overrides: Partial<Incident> = {}): Incident => ({
  id: "w_1",
  inspectionId: "i_1",
  severity: "CRITICAL",
  status: "OPEN",
  ...overrides,
});

const UNRESOLVED = ["OPEN", "UNDER_REVIEW", "REQUIRES_ESCALATION", "SOMETHING_NEW"];

const BLOCKED_STEPS: Array<[string, GuardFn]> = [
  ["attest stabilisation", attestStabilisationGuard],
  ["clear the WHS hold", whsClearedGuard],
  ["start close-out", initiateCloseoutGuard],
  ["close the claim", closeClaimGuard],
];

describe.each(BLOCKED_STEPS)("%s", (_step, guard) => {
  it.each(UNRESOLVED)("is refused while the incident is %s", async (status) => {
    for (const severity of ["HIGH", "CRITICAL"]) {
      const res = await guard(db([incident({ status, severity })]), ctx);
      expect(res.passed).toBe(false);
      // Close Job shows its reason to the office, so it says it in words.
      expect(res.reason).toMatch(/high(\/| or )critical/i);
    }
  });

  it("goes ahead once the incident is CLOSED", async () => {
    expect((await guard(db([incident({ status: "CLOSED" })]), ctx)).passed).toBe(true);
  });

  it("ignores lower severities and other jobs, as before", async () => {
    const others = [
      incident({ severity: "MEDIUM" }),
      incident({ inspectionId: "i_2" }),
    ];
    expect((await guard(db(others), ctx)).passed).toBe(true);
  });
});

describe("raise a WHS incident on the claim", () => {
  it.each(UNRESOLVED)("is allowed for an incident that is %s", async (status) => {
    const res = await whsIncidentRaisedGuard(db([incident({ status })]), ctx);
    expect(res.passed).toBe(true);
  });

  it("is refused when the only incident is CLOSED", async () => {
    const res = await whsIncidentRaisedGuard(
      db([incident({ status: "CLOSED" })]),
      ctx,
    );
    expect(res.passed).toBe(false);
  });
});

describe("the count in the message", () => {
  it.each([
    [499, "499 HIGH"],
    [500, "at least 500 HIGH"],
  ])("%i rows reads as %s", async (rows, text) => {
    const many = Array.from({ length: rows }, (_, i) => incident({ id: `w_${i}` }));
    expect((await whsClearedGuard(db(many), ctx)).reason).toContain(text);
  });
});

describe("one owner for the rule", () => {
  it("every step whose guard reads incidents is checked again as it is saved", async () => {
    const reads: string[] = [];
    for (const key of TRANSITION_KEYS) {
      const fake = db([]);
      let read = false;
      const watched = new Proxy(fake, {
        get(target, name) {
          if (name === "wHSIncident") read = true;
          return target[name as keyof typeof target];
        },
      });
      await Promise.resolve(guardFor(key)(watched, { ...ctx, key })).catch(() => undefined);
      if (read) reads.push(key);
    }
    expect(reads.sort()).toEqual([...INCIDENT_CHECKED_STEPS].sort());
  });

  it("every WHS read in the guards uses the shared filter", () => {
    const dir = path.resolve(__dirname, "..");
    let reads = 0;
    for (const file of readdirSync(dir).filter((name) => name.endsWith(".ts"))) {
      const source = readFileSync(path.join(dir, file), "utf8");
      for (const read of source.matchAll(/wHSIncident\.\w+\(\{\s*([^\n]+)/g)) {
        reads += 1;
        expect(read[1]).toMatch(/^where: unresolvedBlockingIncidents\((ctx\.)?inspectionId\),$/);
      }
    }
    expect(reads).toBe(5);
  });
});
