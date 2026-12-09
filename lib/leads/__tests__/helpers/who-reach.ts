/**
 * RA-8011 Slice C: the reach table the PGlite lead suites share.
 *
 * The real reach helpers need the whole user and organisation schema and have
 * their own suite (lib/auth/__tests__/lead-reach.test.ts, which also runs the
 * real `singleTenant` filter). Here each fixture user gets a read and a write
 * owner list of the same shape the helpers return, so a service that read
 * with the wrong reach, or dropped `singleTenant`, changes an outcome.
 *
 * Fixture: business A has admin-a (owner), manager-a and tech-a, each with one
 * client (c-a, c-m, c-t). Business B has admin-b with c-b. "operator" is an
 * allowlisted support operator whose reach spans everyone, except under
 * `singleTenant`, where it is its own (empty) organisation and not platform.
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
  operator: { read: null, write: null, platform: true },
};

/** Every call's options, so a test can see `singleTenant` was asked for. */
export const reachCalls: { kind: string; userId: string | null; singleTenant: boolean }[] = [];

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
    async (session: SessionArg, options?: { singleTenant?: boolean }) => {
      const singleTenant = options?.singleTenant === true;
      reachCalls.push({ kind, userId: session?.user?.id ?? null, singleTenant });
      const who = whoOf(session);
      if (!who) return { ok: false as const, status: 401 as const, reason: "Unauthorized" };
      if (who.platform && singleTenant) {
        // The operator's own organisation: only clients it owns (none).
        return { ok: true as const, data: { client: ownersWhere([session!.user!.id!]) }, platform: false };
      }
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
