import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", async () => ({
  prisma: (await import("./helpers/fake-tenant-db")).fakePrisma,
}));

import { resolveInvoiceWriteReach } from "@/lib/auth/assert-tenancy";
import { USERS, matches, seed, sessionFor } from "./helpers/fake-tenant-db";

const INVOICES = ["admin-a", "manager-a", "tech-a", "admin-b"].map((userId) => ({
  id: userId, userId, workspaceId: null,
}));

beforeEach(() => seed({ user: [...USERS], client: [...INVOICES] }));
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
