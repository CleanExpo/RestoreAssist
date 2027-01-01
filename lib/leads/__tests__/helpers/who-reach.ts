/**
 * RA-8011 Slice C: the reach table the PGlite lead suites share.
 *
 * The real reach helpers need the whole user and organisation schema and have
 * their own suite (lib/auth/__tests__/lead-reach.test.ts). Here each fixture
 * user gets a read and a write owner list of the same shape the helpers
 * return, so a service that read with the wrong reach changes an outcome.
 *
 * Fixture: business A has admin-a (owner), manager-a and tech-a, each with one
 * client (c-a, c-m, c-t). Business B has admin-b with c-b. "staff" is a
 * RestoreAssist login as the real helpers treat it since RA-9330: its own
 * (empty) business and nothing else. "operator" is a reach the real helpers no
 * longer return; it only exercises the operator log lines the lead services
 * still carry, until those are removed.
 *
 * Use from a test file:
 *   vi.mock("@/lib/auth/assert-tenancy", async (orig) =>
 *     (await import("./helpers/who-reach")).withWhoReach(await orig()));
 */
import type { Prisma } from "@prisma/client";

type Who = { read: string[] | null; write: string[] | null; platform?: boolean };
const ORG_A = ["admin-a", "manager-a", "tech-a"];
export const WHO: Record<string, Who> = {
  "admin-a": { read: ORG_A, write: ORG_A },
  "manager-a": { read: ORG_A, write: ["manager-a"] },
  "tech-a": { read: ["tech-a"], write: ["tech-a"] },
  "admin-b": { read: ["admin-b"], write: ["admin-b"] },
  staff: { read: ["staff"], write: ["staff"] },
  operator: { read: null, write: null, platform: true },
};

/** Every call, so a test can see which reach a service asked for. */
export const reachCalls: { kind: string; userId: string | null }[] = [];

type SessionArg = { user?: { id?: string | null } | null } | null;

function ownersWhere(owners: string[] | null): Prisma.ClientWhereInput {
  return owners === null ? {} : { userId: { in: owners } };
}

function whoOf(session: SessionArg): Who | undefined {
  return session?.user?.id ? WHO[session.user.id] : undefined;
}

export function withWhoReach<T extends object>(actual: T): T {
  const reach =
    (kind: "read" | "write") =>
    async (session: SessionArg) => {
      reachCalls.push({ kind, userId: session?.user?.id ?? null });
      const who = whoOf(session);
      if (!who) return { ok: false as const, status: 401 as const, reason: "Unauthorized" };
      return {
        ok: true as const,
        data: { client: ownersWhere(who[kind]) },
        platform: who.platform === true,
      };
    };
  return {
    ...actual,
    resolveLeadReach: reach("read"),
    resolveLeadWriteReach: reach("write"),
    resolveInspectionReach: async (session: SessionArg) => {
      const who = whoOf(session);
      if (!who) return { ok: false as const, status: 401 as const, reason: "Unauthorized" };
      return {
        ok: true as const,
        data: who.read === null ? {} : { userId: { in: who.read } },
      };
    },
  };
}
