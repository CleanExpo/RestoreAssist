import type { LucideIcon } from "lucide-react";
import {
  Plus,
  FileText,
  Users,
  Settings,
  Receipt,
  CreditCard,
  HelpCircle,
  LayoutDashboard,
  ClipboardCheck,
  CalendarDays,
  ScrollText,
  Inbox,
  Package,
} from "lucide-react";

/**
 * Sidebar navigation configuration for the dashboard.
 *
 * Two surfaces are exposed:
 *
 *  - {@link simpleNavItems}: a short, plain-language list shown by default to
 *    every non-technician user. "Simple mode" is the default experience — a
 *    user only sees the full, dense nav once they opt into Advanced mode.
 *  - {@link buildAdvancedNavGroups}: the existing 24-item nav re-organised
 *    under labelled section headers so every destination is still reachable,
 *    just grouped instead of one flat list.
 *
 * Mode is driven by the user's persisted `experienceMode` (read/written via
 * `/api/user/experience-mode`):
 *   - `APPRENTICE` | null | undefined  => Simple mode
 *   - `EXPERIENCED`                     => Advanced mode
 * New accounts default to Simple.
 *
 * This module owns *only* the static parts of the nav (labels/hrefs/icons).
 * Role/billing/admin gating and the rendering itself remain in
 * `app/dashboard/layout.tsx`.
 */

export type ExperienceMode = "APPRENTICE" | "EXPERIENCED";

/** A single sidebar nav item. Shape matches the existing layout items. */
export interface NavItem {
  icon: LucideIcon;
  label: string;
  href: string;
  /** Highlighted call-to-action styling (e.g. "New Report"). */
  highlight?: boolean;
  /** Special palette (e.g. the gold Upgrade item). */
  special?: boolean;
  /** Admin-only item — gated + visually subdued in the layout. */
  adminOnly?: boolean;
}

/** A labelled group of nav items, rendered under a section header. */
export interface NavGroup {
  /** Section header shown above the group (uppercase in the UI). */
  label: string;
  items: NavItem[];
}

/**
 * Resolve the active mode from the persisted value. Anything other than an
 * explicit `EXPERIENCED` opt-in (including null/undefined for brand-new
 * accounts) maps to Simple mode.
 */
export function isAdvancedMode(
  experienceMode: ExperienceMode | null | undefined,
): boolean {
  return experienceMode === "EXPERIENCED";
}

/**
 * SIMPLE mode — the default. Plain-language entries, each pointing at a
 * real, existing route under `app/dashboard/**`.
 */
export const simpleNavItems: NavItem[] = [
  { icon: LayoutDashboard, label: "Overview", href: "/dashboard" },
  { icon: ClipboardCheck, label: "My Jobs", href: "/dashboard/inspections" },
  {
    icon: Plus,
    label: "Make a Report",
    href: "/dashboard/reports/new",
    highlight: true,
  },
  { icon: FileText, label: "My Reports", href: "/dashboard/reports" },
  { icon: Users, label: "My Clients", href: "/dashboard/clients" },
  {
    icon: CalendarDays,
    label: "Job schedule",
    href: "/dashboard/inspections/schedule",
  },
  // "Get a Bill Out" -> the canonical *standalone* billing entry point.
  // `/dashboard/invoices/new` is a self-contained create form: a user can
  // land there and bill any client immediately (manual or client-linked).
  // The report→invoice bridge at `/dashboard/restoration-documents/invoice/new`
  // is intentionally NOT used here because it requires a `?reportId=` query
  // param to seed from a report — without report context that page has nothing
  // to invoice, so it is not a valid "just bill someone" entry point.
  { icon: Receipt, label: "Get a Bill Out", href: "/dashboard/invoices/new" },
  { icon: ScrollText, label: "Invoices", href: "/dashboard/invoices" },
  // "Account & Billing" merges the Subscription/Upgrade concept into one
  // plain-language entry pointing at the subscription management page.
  {
    icon: CreditCard,
    label: "Account & Billing",
    href: "/dashboard/subscription",
  },
  { icon: HelpCircle, label: "Help", href: "/dashboard/help" },
];

/**
 * RA-8271 — the side-panel tab for the optional packs. RestoreAssist is the
 * CRM; the packs add field and admin features on top. Before this tab, the
 * packs were only reachable in Advanced mode, and every new owner starts in
 * Simple mode, so a new owner never saw them.
 */
export const FIELD_ADDONS_NAV_ITEM: NavItem = {
  icon: Package,
  // RA-8665 (founder, 28/11/2026): the packs were buried. The tab is called
  // Add-Ons and sits near the top of both menus.
  label: "Add-Ons",
  href: "/dashboard/addons",
};

/**
 * Whether the Field Add-Ons tab shows: the business owner only (managers
 * and technicians never buy packs), and never in the iOS app, which hides
 * every purchase surface (Apple 3.1.1).
 */
export function fieldAddonsTabVisible(input: {
  role: string | null | undefined;
  hideBillingNav: boolean;
}): boolean {
  if (input.hideBillingNav) return false;
  // The page is ADMIN-only (lib/auth/dashboard-page-access.ts); a tab that
  // opened onto a refusal would be worse than no tab.
  return input.role === "ADMIN";
}

export const SIMPLE_MANAGER_LINKS: NavItem[] = [
  { icon: Users, label: "Team", href: "/dashboard/team" },
  { icon: Settings, label: "Settings", href: "/dashboard/settings" },
];

/**
 * Simple-mode sidebar — optional manager inbox appended by the shell.
 *
 * `showFieldAddons` is decided by the shell from the same rule as the
 * Subscription link: the business owner only, and never in the iOS app
 * (Apple 3.1.1). The page itself is owner-only (dashboard-page-access.ts).
 */
export function buildSimpleNavItems(options?: {
  isManager?: boolean;
  showFieldAddons?: boolean;
}): NavItem[] {
  const items: NavItem[] = [...simpleNavItems];
  if (options?.showFieldAddons) {
    // RA-8665: straight after Overview, near the top, so an owner sees the
    // packs without hunting for them.
    const at = items.findIndex((i) => i.href === "/dashboard");
    items.splice(at + 1, 0, FIELD_ADDONS_NAV_ITEM);
  }
  if (options?.isManager) {
    items.push(...SIMPLE_MANAGER_LINKS);
    // RA-8523: the manager destinations go in once, at the top. They used to
    // be appended here and then prepended again, so the sidebar listed the
    // Completeness inbox twice and React warned about a duplicate key.
    const managerHrefs = new Set<string>(MANAGER_NAV_HREFS.map((i) => i.href));
    const rest = items.filter(
      (i) => i.href !== "/dashboard" && !managerHrefs.has(i.href),
    );
    return [
      ...MANAGER_NAV_HREFS.map((i) => ({
        icon: Inbox,
        label: i.label,
        href: i.href,
      })),
      ...rest,
      {
        icon: LayoutDashboard,
        label: "Workspace summary",
        href: "/dashboard?stay=1",
      },
    ];
  }
  return items;
}

/**
 * Platform (RestoreAssist staff) destinations — including Simple mode.
 * Shown only via `platformNavHrefs`, never on role alone: every business owner
 * is ADMIN. Icons are filled in by DashboardShell (this module only owns
 * href/label).
 */
export const ADMIN_NAV_HREFS = [
  { label: "Admin", href: "/dashboard/admin" },
  { label: "NIR Pilot", href: "/dashboard/admin/pilot" },
  { label: "Content Gate", href: "/dashboard/admin/content-gate" },
  { label: "Governance", href: "/dashboard/governance" },
  { label: "Restoration Insights", href: "/dashboard/admin/restoration-insights" },
  { label: "Margot", href: "/dashboard/margot/home" },
] as const;

/**
 * The platform destinations a user may see in the sidebar. `role: "ADMIN"` is
 * granted to every self-registered business owner, so it is not enough: the
 * caller must also be a platform support operator, resolved on the server
 * (`isAllowlistedPlatformSupportOperator`) and passed down as a boolean. The allowlist
 * widens an ADMIN only; it never promotes a MANAGER or USER.
 */
export function platformNavHrefs(options: {
  role: string | undefined;
  isPlatformOperator: boolean | undefined;
}): ReadonlyArray<(typeof ADMIN_NAV_HREFS)[number]> {
  return options.role === "ADMIN" && options.isPlatformOperator === true
    ? ADMIN_NAV_HREFS
    : [];
}

/** Manager/owner ops — appended in the shell (server routes enforce access). */
/** Appended in Advanced nav for managers — schedule is already in simpleNavItems. */
export const MANAGER_NAV_HREFS = [
  {
    label: "Completeness inbox",
    href: "/dashboard/operations/completeness-inbox",
  },
] as const;

/**
 * Build the ADVANCED-mode grouped nav from the flat list the layout already
 * computes (which carries role/billing/admin gating). Every item from the flat
 * list is placed into exactly one labelled group; any item that doesn't match a
 * known destination (e.g. a future addition) falls through into a "More" group
 * so nothing is ever silently dropped.
 *
 * Grouping is keyed by href so it stays stable even if labels change.
 */
export function buildAdvancedNavGroups(flatItems: NavItem[]): NavGroup[] {
  // Group render order. The HREF_TO_GROUP map below assigns each destination
  // to exactly one of these.
  const GROUP_ORDER = [
    // RA-8665: the packs lead the Advanced menu, near the top.
    "Add-Ons",
    "Jobs",
    "Documents & Billing",
    "Compliance & WHS",
    "Insights",
    "Setup",
    "Admin",
  ] as const;

  type GroupLabel = (typeof GROUP_ORDER)[number];

  const HREF_TO_GROUP: Record<string, GroupLabel> = {
    // Jobs — Reports, Inspections, Clients (+ Dashboard home, Field Mode)
    "/dashboard": "Jobs",
    "/dashboard/reports/new": "Jobs",
    "/dashboard/reports": "Jobs",
    "/dashboard/inspections": "Jobs",
    "/dashboard/inspections/schedule": "Jobs",
    "/dashboard/operations/completeness-inbox": "Jobs",
    "/dashboard/clients": "Jobs",
    "/dashboard/field": "Jobs",
    // Documents & Billing — Invoices, Restoration Documents, Quote Generator,
    // Subscription/Upgrade (+ Media Library)
    "/dashboard/invoices": "Documents & Billing",
    "/dashboard/restoration-documents": "Documents & Billing",
    "/dashboard/quote": "Documents & Billing",
    "/dashboard/subscription": "Documents & Billing",
    "/dashboard/pricing": "Documents & Billing",
    "/dashboard/media": "Documents & Billing",
    // Compliance & WHS (governance is adminOnly → Admin group via flag)
    "/dashboard/whs": "Compliance & WHS",
    "/dashboard/claims": "Compliance & WHS",
    "/dashboard/cost-libraries": "Documents & Billing",
    // Insights — Analytics, Claims Analysis (+ Interviews)
    "/dashboard/analytics": "Insights",
    "/dashboard/claims-analysis": "Insights",
    "/dashboard/interviews": "Insights",
    // Setup — Team, Integrations, Pricing Configuration, Settings (+ Feedback,
    // Tutorials, Help)
    "/dashboard/addons": "Add-Ons",
    "/dashboard/team": "Setup",
    "/dashboard/contractors": "Setup",
    "/dashboard/integrations": "Setup",
    "/dashboard/pricing-config": "Setup",
    "/dashboard/settings": "Setup",
    "/dashboard/feedback": "Setup",
    "/dashboard/learn": "Setup",
    "/dashboard/help": "Setup",
    // Admin (also caught by the adminOnly flag below)
    "/dashboard/admin": "Admin",
    "/dashboard/admin/pilot": "Admin",
    "/dashboard/admin/content-gate": "Admin",
    "/dashboard/admin/restoration-insights": "Admin",
    "/dashboard/governance": "Admin",
    "/dashboard/margot": "Admin",
    "/dashboard/margot/home": "Admin",
    "/dashboard/margot/social": "Admin",
  };

  const groups: Record<GroupLabel, NavItem[]> = {
    "Add-Ons": [],
    Jobs: [],
    "Documents & Billing": [],
    "Compliance & WHS": [],
    Insights: [],
    Setup: [],
    Admin: [],
  };
  const overflow: NavItem[] = [];

  for (const item of flatItems) {
    if (item.adminOnly) {
      groups.Admin.push(item);
      continue;
    }
    const groupLabel = HREF_TO_GROUP[item.href];
    if (groupLabel) {
      groups[groupLabel].push(item);
    } else {
      // Unknown destination (e.g. a newly added nav item not yet grouped):
      // keep it reachable rather than dropping it.
      overflow.push(item);
    }
  }

  const result: NavGroup[] = GROUP_ORDER.map((label) => ({
    label,
    items: groups[label],
  })).filter((g) => g.items.length > 0);

  if (overflow.length > 0) {
    result.push({ label: "More", items: overflow });
  }

  return result;
}
