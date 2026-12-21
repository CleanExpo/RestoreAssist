/**
 * D-023: only a caller who may see money can create a client portal link, or be
 * handed one. This walks every route file, so a new way to make a link fails
 * here until it asks who the caller is.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const API = join(process.cwd(), "app", "api");
const MAKES_OR_EXTENDS_A_LINK =
  /\b(clientPortalAccount|portalInvitation)\s*\.\s*(create|createMany|upsert|update|updateMany)\(|\bgeneratePortalToken\(|\bextendAndEmailPortalInvitation\(/;
/** The price rule, or the stricter database admin check. */
const ASKS_WHO = /\bassertMoneyViewer\(session\)|\bverifyAdminFromDb\(session\)/;

function routes(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return e.name === "__tests__" ? [] : routes(full);
    return e.name === "route.ts" ? [full] : [];
  });
}

const makers = routes(API)
  .map((file) => ({
    path: relative(API, file).split(sep).join("/"),
    source: readFileSync(file, "utf8"),
  }))
  .filter((r) => MAKES_OR_EXTENDS_A_LINK.test(r.source));

describe("every route that makes a client portal link", () => {
  it("is found by the walk", () => {
    expect(makers.map((m) => m.path).sort()).toEqual([
      "admin/clients/[clientId]/portal-account/route.ts",
      "admin/portal-accounts/[id]/revoke/route.ts",
      "admin/portal-accounts/[id]/rotate/route.ts",
      "inspections/[id]/client-portal-link/route.ts",
      "portal/invitations/[id]/resend/route.ts",
      "portal/invitations/route.ts",
    ]);
  });

  it.each(makers.map((m) => [m.path, m.source]))("%s asks whether the caller may see money", (_path, source) => {
    expect(source).toMatch(ASKS_WHO);
  });
});
