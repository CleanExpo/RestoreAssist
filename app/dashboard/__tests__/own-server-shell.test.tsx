/**
 * RA-9214: what a client's own server shows about its licence, and what it no
 * longer offers. The banner is the real server component with the real licence
 * reader; only the clock and the licence are supplied.
 */
import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";

import { LicenceBanner } from "@/components/licence/LicenceBanner";
import {
  LICENCE_PREFIX,
  resetLicenceCache,
  setLicenceStatusOptionsForTest,
} from "@/lib/licence/licence";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const body = Buffer.from(
  JSON.stringify({
    licenceId: "lic_test_banner",
    businessName: "Example Restorations Pty Ltd",
    seats: 3,
    expiresAt: "2027-06-30T23:59:59.000Z",
    plan: "standard",
  }),
).toString("base64url");
const signed = `${LICENCE_PREFIX}.${body}`;
const licence = `${signed}.${sign(null, Buffer.from(signed), privateKey).toString("base64url")}`;

function banner(now: string, selfHosted: string | undefined = "true", token: string = licence) {
  resetLicenceCache();
  setLicenceStatusOptionsForTest({ selfHosted, licence: token, publicKey, now: new Date(now) });
  const element = LicenceBanner();
  return element ? renderToStaticMarkup(element) : "";
}

afterEach(() => {
  setLicenceStatusOptionsForTest(null);
  resetLicenceCache();
});

describe("licence reminder", () => {
  it("says nothing while the licence is paid up, or on the shared deployment", () => {
    expect(banner("2027-01-10T00:00:00Z")).toBe("");
    expect(banner("2027-08-01T00:00:00Z", "false")).toBe("");
  });

  it("appears during grace and once read-only, with different words", () => {
    const grace = banner("2027-07-05T00:00:00Z");
    const ended = banner("2027-08-01T00:00:00Z");
    expect(grace).toContain('data-testid="licence-banner"');
    expect(ended).toContain('data-testid="licence-banner"');
    expect(ended).not.toBe(grace);
  });

  it("appears when there is no licence", () => {
    expect(banner("2027-01-10T00:00:00Z", "true", "")).toContain('role="status"');
  });
});

describe("no plan to buy on a client's own server", () => {
  const shell = readFileSync(join(process.cwd(), "app/dashboard/DashboardShell.tsx"), "utf8");
  const layout = readFileSync(join(process.cwd(), "app/dashboard/layout.tsx"), "utf8");

  it("the layout tells the shell, and gives it the licence reminder to draw", () => {
    expect(layout).toContain("isSelfHosted={isLicenceEnforcedNow()}");
    expect(layout).toContain("licenceNotice={<LicenceBanner />}");
    expect(shell).toContain("{licenceNotice}");
    expect(shell).toContain("const hidePlanBilling = hideBillingNav || isSelfHosted;");
  });

  it.each(["TrialCountdownBanner", "PastDueBanner", "CancellationCountdownBanner", "CreditExhaustModal"])(
    "%s follows it",
    (name) => {
      expect(shell).toContain(`{!hidePlanBilling && <${name}`);
      expect(shell).not.toContain(`{!hideBillingNav && <${name}`);
    },
  );
});
