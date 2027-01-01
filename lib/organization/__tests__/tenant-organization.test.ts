import { beforeEach, expect, it, vi } from "vitest";
import { resolveJobOrganization } from "../tenant-organization";

const { tenant, user, findUnique, findMany } = vi.hoisted(() => ({
  tenant: vi.fn(),
  user: vi.fn(),
  findUnique: vi.fn(),
  findMany: vi.fn(),
}));
vi.mock("@/lib/organization-credits", () => ({ getResourceTenant: tenant }));
vi.mock("@/lib/prisma", () => ({
  prisma: { user: { findUnique: user }, organization: { findUnique, findMany } },
}));

const made = new Date(100);
const org = { id: "org", ownerId: "owner", createdAt: new Date(1) };
beforeEach(() => {
  vi.clearAllMocks();
  user.mockResolvedValue({ organizationLeftAt: null });
  findUnique.mockResolvedValue(org);
  findMany.mockResolvedValue([org]);
});

it("uses the organisation proven to own the job", async () => {
  tenant.mockResolvedValue({ ownerId: "owner", organizationId: "org" });
  expect((await resolveJobOrganization("tech", made))?.id).toBe("org");
  expect(tenant).toHaveBeenCalledWith("tech", made);
});

it("names no business when the creator joined it after the job was made", async () => {
  tenant.mockResolvedValue(null);
  expect(await resolveJobOrganization("tech", made)).toBeNull();
});

it("uses an owner's only organisation", async () => {
  tenant.mockResolvedValue({ ownerId: "owner", organizationId: null });
  expect((await resolveJobOrganization("owner", made))?.id).toBe("org");
});

it("names no business when the creator left a team after making the job", async () => {
  tenant.mockResolvedValue({ ownerId: "tech", organizationId: null });
  user.mockResolvedValue({ organizationLeftAt: new Date(200) });
  expect(await resolveJobOrganization("tech", made)).toBeNull();
  expect(findMany).not.toHaveBeenCalled();
});
