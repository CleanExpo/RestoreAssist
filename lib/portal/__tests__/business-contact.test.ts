import { beforeEach, describe, expect, it, vi } from "vitest";
import { getResourceTenant } from "@/lib/organization-credits";
import { loadBusinessContactForJob, loadBusinessContactForPortalToken, telHref } from "../business-contact";

const prisma = vi.hoisted(() => ({
  organization: { findUnique: vi.fn(), findMany: vi.fn() },
  user: { findUnique: vi.fn() },
  clientPortalAccount: { findUnique: vi.fn() },
  inspection: { findFirst: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma }));
vi.mock("@/lib/organization-credits", () => ({ getResourceTenant: vi.fn() }));

const tenant = vi.mocked(getResourceTenant);
const createdAt = new Date("2026-06-01T00:00:00Z");
const select = { name: true, tradingName: true, phone: true };
beforeEach(() => { vi.resetAllMocks(); });

describe("loadBusinessContactForJob", () => {
  it("uses the job's original organisation even when the creator has moved", async () => {
    tenant.mockResolvedValue({ organizationId: "original", ownerId: "owner" });
    prisma.organization.findUnique.mockResolvedValue({
      tradingName: " Acme ", name: "Legal", phone: " 07 5555 1234 ",
    });
    expect(await loadBusinessContactForJob("creator", createdAt))
      .toEqual({ name: "Acme", phone: "07 5555 1234" });
    expect(tenant).toHaveBeenCalledWith("creator", createdAt);
    expect(prisma.organization.findUnique).toHaveBeenCalledWith({ where: { id: "original" }, select });
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it("uses the owner's organisation only when the owner owns exactly one", async () => {
    tenant.mockResolvedValue({ organizationId: null, ownerId: "owner" });
    prisma.organization.findMany.mockResolvedValue([{ tradingName: " ", name: " Legal ", phone: " " }]);
    expect(await loadBusinessContactForJob("creator", createdAt)).toEqual({ name: "Legal", phone: null });
    expect(prisma.organization.findMany).toHaveBeenCalledWith({ where: { ownerId: "owner" }, select, take: 2 });
  });

  it("returns no contact when the owner owns none or several organisations", async () => {
    tenant.mockResolvedValue({ organizationId: null, ownerId: "owner" });
    prisma.organization.findMany.mockResolvedValueOnce([]);
    expect(await loadBusinessContactForJob("creator", createdAt)).toBeNull();
    prisma.organization.findMany.mockResolvedValueOnce([{ name: "A" }, { name: "B" }]);
    expect(await loadBusinessContactForJob("creator", createdAt)).toBeNull();
  });

  it("returns no contact for an unresolved tenant or a failed lookup", async () => {
    tenant.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("lookup failed"));
    expect(await loadBusinessContactForJob("creator", createdAt)).toBeNull();
    expect(await loadBusinessContactForJob("creator", createdAt)).toBeNull();
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(prisma.organization.findUnique).not.toHaveBeenCalled();
  });
});

describe("loadBusinessContactForPortalToken", () => {
  it("resolves the tenant from the inspection scoped to the account's client", async () => {
    prisma.clientPortalAccount.findUnique.mockResolvedValue({ clientId: "c", inspectionId: "i" });
    prisma.inspection.findFirst.mockResolvedValue({ userId: "creator", createdAt });
    tenant.mockResolvedValue({ organizationId: "original", ownerId: "owner" });
    prisma.organization.findUnique.mockResolvedValue({ name: "Acme" });
    expect(await loadBusinessContactForPortalToken("tok")).toEqual({ name: "Acme", phone: null });
    expect(prisma.inspection.findFirst).toHaveBeenCalledWith({
      where: { id: "i", report: { clientId: "c" } },
      select: { userId: true, createdAt: true },
    });
    expect(tenant).toHaveBeenCalledWith("creator", createdAt);
  });

  it("returns no contact for an account without an inspection", async () => {
    prisma.clientPortalAccount.findUnique.mockResolvedValue({ clientId: "c", inspectionId: null });
    expect(await loadBusinessContactForPortalToken("tok")).toBeNull();
    expect(prisma.inspection.findFirst).not.toHaveBeenCalled();
  });
});

it("keeps only digits and a leading plus in call links", () => {
  expect(telHref(" +61 7 5555-1234 ")).toBe("tel:+61755551234");
  expect(telHref("(07) 5555+1234")).toBe("tel:0755551234");
});
