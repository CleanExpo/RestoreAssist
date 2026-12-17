import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Two "tenants" in a fake organisation table. Org A belongs to the Lucas
 * partner (Mario Conde's RackVant); org B is an ordinary RestoreAssist firm.
 * The mock answers ONLY by the id in `where`, the way the real table does, so a
 * lookup that drops or widens the where clause is caught.
 */
const LUCAS = {
  productName: "Lucas",
  logoUrl: "https://res.cloudinary.com/demo/image/upload/lucas-logo.png",
  primaryColor: "#103e2a",
  supportEmail: "support@example.com",
  senderName: null,
  assistantName: null,
};
const ORGS: Record<string, { partnerBrand: typeof LUCAS | null }> = {
  "org-a-lucas": { partnerBrand: LUCAS },
  "org-b-plain": { partnerBrand: null },
};

const { findUnique, findFirst } = vi.hoisted(() => ({
  findUnique: vi.fn(),
  findFirst: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { organization: { findUnique, findFirst } },
}));

import {
  RESTOREASSIST_PLATFORM_BRAND,
  brandedFromAddress,
  deploymentProductName,
  partnerBrandFromEnv,
  partnerBrandInputSchema,
  resolvePlatformBrand,
} from "../platform-brand";
import {
  brandedPlatformSender,
  getPlatformBrandForOrganization,
} from "../get-platform-brand";

beforeEach(() => {
  vi.clearAllMocks();
  findUnique.mockImplementation(async (args: { where?: { id?: string } }) => {
    const id = args?.where?.id;
    return id && ORGS[id] ? ORGS[id] : null;
  });
  // A query without a tenant key would see "some" organisation: model that as
  // the first row, which is the Lucas one.
  findFirst.mockImplementation(async () => ORGS["org-a-lucas"]);
});

describe("resolvePlatformBrand", () => {
  it("defaults to RestoreAssist with no record and no env", () => {
    const b = resolvePlatformBrand(null, null);
    expect(b.productName).toBe("RestoreAssist");
    expect(b.senderName).toBe("RestoreAssist");
    expect(b.assistantName).toBe("Margot");
    expect(b.isWhiteLabel).toBe(false);
  });

  it("uses a partner's product name, and sends mail as that product", () => {
    const b = resolvePlatformBrand({ productName: "Lucas" }, null);
    expect(b.productName).toBe("Lucas");
    expect(b.senderName).toBe("Lucas");
    expect(b.isWhiteLabel).toBe(true);
    // Fields the partner did not supply fall through to RestoreAssist.
    expect(b.logoUrl).toBe(RESTOREASSIST_PLATFORM_BRAND.logoUrl);
  });

  it("record wins over env, env wins over default, field by field", () => {
    const env = partnerBrandFromEnv({
      WHITE_LABEL_PRODUCT_NAME: "Env Product",
      WHITE_LABEL_PRIMARY_COLOR: "#123456",
    });
    const b = resolvePlatformBrand({ productName: "Lucas" }, env);
    expect(b.productName).toBe("Lucas");
    expect(b.primaryColor).toBe("#123456");
  });

  it("skips invalid values instead of rendering them", () => {
    const b = resolvePlatformBrand(
      {
        productName: "   ",
        logoUrl: "http://insecure.example.com/x.png",
        primaryColor: "green",
        supportEmail: "not-an-email",
      },
      null,
    );
    expect(b).toEqual(RESTOREASSIST_PLATFORM_BRAND);
  });

  it("the admin schema refuses an http logo and a bad colour", () => {
    expect(
      partnerBrandInputSchema.safeParse({ productName: "Lucas", logoUrl: "http://x.y/z.png" })
        .success,
    ).toBe(false);
    expect(
      partnerBrandInputSchema.safeParse({ productName: "Lucas", primaryColor: "#12345" }).success,
    ).toBe(false);
    expect(
      partnerBrandInputSchema.safeParse({ productName: "Lucas", primaryColor: "#103e2a" }).success,
    ).toBe(true);
  });
});

describe("deployment-level brand (self-hosted white-label server)", () => {
  it("is RestoreAssist when no WHITE_LABEL_* variable is set", () => {
    expect(deploymentProductName({})).toBe("RestoreAssist");
  });
  it("follows WHITE_LABEL_PRODUCT_NAME", () => {
    expect(deploymentProductName({ WHITE_LABEL_PRODUCT_NAME: "Lucas" })).toBe("Lucas");
  });
});

describe("getPlatformBrandForOrganization: tenancy", () => {
  it("serves the partner brand to the partner's organisation", async () => {
    const b = await getPlatformBrandForOrganization("org-a-lucas");
    expect(b.productName).toBe("Lucas");
  });

  it("never serves one organisation another organisation's brand", async () => {
    const b = await getPlatformBrandForOrganization("org-b-plain");
    expect(b.productName).toBe("RestoreAssist");
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "org-b-plain" } }),
    );
  });

  it("an unknown or missing organisation gets the default, not a neighbour", async () => {
    expect((await getPlatformBrandForOrganization("org-zzz")).productName).toBe("RestoreAssist");
    expect((await getPlatformBrandForOrganization(null)).productName).toBe("RestoreAssist");
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("a failed read falls back to the default", async () => {
    findUnique.mockRejectedValueOnce(new Error("db down"));
    expect((await getPlatformBrandForOrganization("org-a-lucas")).productName).toBe(
      "RestoreAssist",
    );
  });
});

describe("outbound mail sender", () => {
  it("keeps the verified address and swaps only the display name", async () => {
    await expect(
      brandedPlatformSender("RestoreAssist <noreply@restoreassist.app>", "org-a-lucas"),
    ).resolves.toBe("Lucas <noreply@restoreassist.app>");
    await expect(
      brandedPlatformSender("RestoreAssist <noreply@restoreassist.app>", "org-b-plain"),
    ).resolves.toBe("RestoreAssist <noreply@restoreassist.app>");
  });

  it("strips header-breaking characters from the sender name", () => {
    const b = { ...RESTOREASSIST_PLATFORM_BRAND, senderName: 'Evil"\r\nBcc: <x>' };
    expect(brandedFromAddress("a@b.co", b)).toBe("EvilBcc: x <a@b.co>");
  });
});
