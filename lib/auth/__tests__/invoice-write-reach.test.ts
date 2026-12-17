import { afterEach, beforeEach, expect, it, vi } from "vitest";

const joined = vi.hoisted(() => ({ at: null as Date | null }));
vi.mock("@/lib/prisma", async () => ({
  prisma: {
    ...(await import("./helpers/fake-tenant-db")).fakePrisma,
    organization: {
      findUnique: async ({ where }: { where: { id: string } }) => ({
        ownerId: where.id === "org-a" ? "admin-a" : "admin-b",
      }),
    },
    userInvite: {
      findFirst: async () => joined.at && {
        usedAt: joined.at, createdAt: new Date(joined.at.getTime() - 86_400_000),
        acceptedUserId: "member", acceptanceProvider: null, organization: null,
      },
    },
  },
}));

import { resolveInvoiceWriteReach } from "@/lib/auth/assert-tenancy";
import { USERS, matches, seed, sessionFor } from "./helpers/fake-tenant-db";

const INVOICES = ["admin-a", "manager-a", "tech-a", "admin-b"].map((userId) => ({
  id: userId, userId, workspaceId: null, createdAt: new Date("2026-06-01"),
}));

beforeEach(() => {
  joined.at = new Date("2026-01-01");
  seed({ user: [...USERS], client: [...INVOICES] });
});
afterEach(() => vi.unstubAllEnvs());

async function reach(userId: string) {
  const result = await resolveInvoiceWriteReach(sessionFor(userId));
  if (!result.ok) throw new Error(result.reason);
  return result.data as object;
}
const reconcilable = async (userId: string) => {
  const where = await reach(userId);
  return INVOICES.filter((invoice) => matches(invoice, where)).map((invoice) => invoice.id);
};

it.each([
  ["admin-a", ["admin-a", "manager-a", "tech-a"]],
  ["manager-a", ["manager-a"]],
  ["admin-b", ["admin-b"]],
] as const)("%s reconciles payments on invoices of %j", async (userId, expected) => {
  expect(await reconcilable(userId)).toEqual(expected);
});

it.each([
  ["made before the member joined", new Date("2026-09-01")],
  ["when the join date can't be proved", null],
] as const)("keeps invoices %s out of the admin's reach", async (_case, at) => {
  joined.at = at;
  expect(await reconcilable("admin-a")).toEqual(["admin-a"]);
  expect(await reconcilable("tech-a")).toEqual(["tech-a"]);
});

it("gives a workspace member nothing through the workspace", async () => {
  expect(JSON.stringify(await reach("manager-a"))).not.toContain("workspace");
});

it("keeps a support operator inside their own business", async () => {
  vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "admin-a");
  expect(await reconcilable("admin-a")).not.toContain("admin-b");
});

it("refuses no session", async () => {
  expect(await resolveInvoiceWriteReach(null)).toMatchObject({ ok: false, status: 401 });
});
