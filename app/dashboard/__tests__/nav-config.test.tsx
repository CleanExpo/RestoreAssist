import { describe, it, expect } from "vitest";
import { simpleWorkspaceHubLinks } from "@/lib/dashboard/workspace-secondary-links";
import {
  buildAdvancedNavGroups,
  buildSimpleNavItems,
  simpleNavItems,
  ADMIN_NAV_HREFS,
  type NavItem,
} from "../nav-config";
import {
  LayoutDashboard,
  Plus,
  HardHat,
  FolderKanban,
  Library,
  Shield,
  Activity,
} from "lucide-react";

/**
 * Guards the Simple-mode credit-check regression: both Simple ("Make a Report")
 * and Advanced ("New Report") must share the same create-report href so the
 * shell can gate on href rather than a brittle label string.
 */
describe("dashboard nav — create-report gate href", () => {
  it("Simple mode Make a Report points at /dashboard/reports/new", () => {
    const makeReport = simpleNavItems.find((i) => i.highlight);
    expect(makeReport?.href).toBe("/dashboard/reports/new");
    expect(makeReport?.label).toBe("Make a Report");
  });

  it("Simple mode includes overview and jobs before the report CTA", () => {
    expect(simpleNavItems[0]?.href).toBe("/dashboard");
    expect(simpleNavItems[1]?.href).toBe("/dashboard/inspections");
  });

  it("lists the six Admin destinations for Simple-mode admin append", () => {
    expect(ADMIN_NAV_HREFS.map((i) => i.href)).toEqual([
      "/dashboard/admin",
      "/dashboard/admin/pilot",
      "/dashboard/admin/content-gate",
      "/dashboard/governance",
      "/dashboard/admin/restoration-insights",
      "/dashboard/margot/home",
    ]);
  });

  it("groups WHS, Claims, and Cost Libraries when present in the flat list", () => {
    const flat: NavItem[] = [
      { icon: LayoutDashboard, label: "Dashboard", href: "/dashboard" },
      {
        icon: Plus,
        label: "New Report",
        href: "/dashboard/reports/new",
        highlight: true,
      },
      { icon: HardHat, label: "WHS", href: "/dashboard/whs" },
      { icon: FolderKanban, label: "Claims", href: "/dashboard/claims" },
      {
        icon: Library,
        label: "Cost Libraries",
        href: "/dashboard/cost-libraries",
      },
      {
        icon: Shield,
        label: "Admin",
        href: "/dashboard/admin",
        adminOnly: true,
      },
      {
        icon: Activity,
        label: "Governance",
        href: "/dashboard/governance",
        adminOnly: true,
      },
    ];

    const groups = buildAdvancedNavGroups(flat);
    const byLabel = Object.fromEntries(groups.map((g) => [g.label, g.items]));

    expect(byLabel["Compliance & WHS"]?.map((i) => i.href)).toEqual(
      expect.arrayContaining(["/dashboard/whs", "/dashboard/claims"]),
    );
    expect(byLabel["Documents & Billing"]?.map((i) => i.href)).toContain(
      "/dashboard/cost-libraries",
    );
    // adminOnly items land in Admin regardless of HREF_TO_GROUP
    expect(byLabel.Admin?.map((i) => i.href)).toEqual(
      expect.arrayContaining([
        "/dashboard/admin",
        "/dashboard/governance",
      ]),
    );
  });
});

describe("buildSimpleNavItems — manager landing", () => {
  it("shows Team and Settings only for owners and managers", () => {
    for (const links of [buildSimpleNavItems, simpleWorkspaceHubLinks]) {
      const managed = links({ isManager: true }).map((item) => item.href);
      const other = links().map((item) => item.href);
      expect(new Set(managed).size).toBe(managed.length);
      for (const href of ["/dashboard/team", "/dashboard/settings"]) {
        expect(managed).toContain(href);
        expect(other).not.toContain(href);
      }
    }
  });

  it("puts completeness inbox first and summary with stay=1", () => {
    const items = buildSimpleNavItems({ isManager: true });
    expect(items[0]?.href).toBe("/dashboard/operations/completeness-inbox");
    expect(items.some((i) => i.href === "/dashboard?stay=1")).toBe(true);
  });

  // RA-8523: the inbox was added twice for managers, so React saw two
  // children with the same key on every dashboard page.
  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    "lists every destination once (isManager %s, showFieldAddons %s)",
    (isManager, showFieldAddons) => {
      const hrefs = buildSimpleNavItems({ isManager, showFieldAddons }).map(
        (i) => i.href,
      );
      expect(hrefs).toEqual([...new Set(hrefs)]);
    },
  );
});

/**
 * RA-8011 Slice C: the pipeline board ships without a nav link. No screen can
 * create a lead yet, so a link would open a board nobody can add to. The link
 * arrives with the "New lead" slice; until then the route exists for testing.
 */
describe("dashboard nav — pipeline board stays unlinked", () => {
  it("has no nav entry for /dashboard/leads in Simple or Advanced mode", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    expect(simpleNavItems.map((i) => i.href)).not.toContain("/dashboard/leads");
    const shell = readFileSync(join(__dirname, "..", "DashboardShell.tsx"), "utf8");
    expect(shell).not.toContain('"/dashboard/leads"');
  });
});
