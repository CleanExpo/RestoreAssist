"use client";

import { AccountMenu } from "@/components/account/AccountMenu";
import { Fragment } from "react";
import type React from "react";
import { useState, useEffect, useLayoutEffect, useRef } from "react";
import Link from "next/link";
import { useRouter, usePathname } from "next/navigation";
import { useServerIosShell } from "@/components/capacitor/ShellPlatformProvider";
import { shouldHideBillingUI } from "@/lib/capacitor";
import {
  LayoutDashboard,
  FileText,
  Users,
  DollarSign,
  Plug,
  BarChart3,
  Settings,
  LogOut,
  Menu,
  X,
  Plus,
  HelpCircle,
  CreditCard,
  Crown,
  FileSearch,
  ClipboardCheck,
  MessageSquare,
  Building2,
  Receipt,
  MessageCircle,
  Calculator,
  Shield,
  FlaskConical,
  Lock,
  Activity,
  Smartphone,
  Camera,
  PlayCircle,
  HardHat,
  Library,
  FolderKanban,
  Bot,
  CalendarDays,
  Inbox,
  GraduationCap,
} from "lucide-react";
import { signOutAndConfirm } from "@/lib/oauth-native";
import {
  forgetInterviewCopies,
  keepOnlyInterviewCopiesOf,
} from "@/lib/interview/device-copies";
import { useSession } from "next-auth/react";
import dynamic from "next/dynamic";
import toast from "react-hot-toast";
import { NirSyncStatusBadge } from "@/components/nir-offline-provider";
import { WhatsNewModal } from "@/components/releases/WhatsNewModal";
import { ProductTour } from "@/components/onboarding/ProductTour";
import { TrialBanner } from "@/components/TrialBanner";
import { PastDueBanner } from "@/components/billing/PastDueBanner";
import { CancellationCountdownBanner } from "@/components/billing/CancellationCountdownBanner";
import TrialCountdownBanner from "@/components/billing/TrialCountdownBanner";
import CreditExhaustModal from "@/components/billing/CreditExhaustModal";
import { AiProviderBanner } from "@/components/dashboard/AiProviderBanner";
import { SimpleWorkspaceContext } from "@/app/dashboard/simple-workspace-context";

const Chatbot = dynamic(() => import("@/components/Chatbot"), { ssr: false });
import GlobalSearch from "@/components/GlobalSearch";
import { AutoBreadcrumbs } from "@/components/AutoBreadcrumbs";
import { MobilePullToRefresh } from "@/components/mobile/MobilePullToRefresh";
import HelpSearchModal from "@/components/help/HelpSearchModal";
import { cn } from "@/lib/utils";
import {
  buildSimpleNavItems,
  buildAdvancedNavGroups,
  FIELD_ADDONS_NAV_ITEM,
  fieldAddonsTabVisible,
  isAdvancedMode,
  ADMIN_NAV_HREFS,
  MANAGER_NAV_HREFS,
  platformNavHrefs,
  type ExperienceMode,
  type NavItem,
} from "./nav-config";
import { isNavItemActive } from "@/lib/dashboard/nav-active";
import { resolveReportCreationPayRoute } from "@/lib/billing/trial-expired-pay-route";
import {
  advancedDashboardModeToggleActive,
  advancedDashboardNavActive,
  advancedDashboardNavIdle,
  advancedDashboardSidebarGroupLabel,
  advancedDashboardSidebarShell,
  simpleDashboardMeshGradient,
} from "@/lib/dashboard/simple-dashboard-theme";

/** Icons for the six Admin destinations — shared by Advanced + Simple mode. */
const ADMIN_NAV_ICONS: Record<
  (typeof ADMIN_NAV_HREFS)[number]["label"],
  typeof Shield
> = {
  Admin: Shield,
  "NIR Pilot": FlaskConical,
  "Content Gate": Lock,
  Governance: Activity,
  "Restoration Insights": BarChart3,
  Margot: Bot,
};

export default function DashboardShell({
  children,
  accountBar,
  isPlatformOperator = false,
}: {
  children: React.ReactNode;
  /**
   * Drawn directly under the top bar, before every other banner. It takes its
   * own space and stays under the top bar while the page scrolls, so it never
   * covers page content and the mobile menus never cover it.
   */
  accountBar?: React.ReactNode;
  /**
   * Resolved on the server by the dashboard layout from the
   * PLATFORM_SUPPORT_USER_IDS allowlist. Only the boolean crosses to the
   * client; the allowlist never does. Defaults to false (fails closed).
   */
  isPlatformOperator?: boolean;
}) {
  // Default: collapsed (icon-only) on tablets to give the content pane
  // breathing room. Apple App Review (1.0.2) flagged the iPad layout because
  // an expanded 256px sidebar on iPad portrait left the main pane cramped
  // and pushed cards off-screen. Lazy SSR-safe init: assume collapsed during
  // SSR (matches the worst case) and refine on mount via useEffect below.
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  // RA-1842 / App Review 3.1.1 — prefer the SERVER iOS-shell verdict so billing
  // nav never paints for one frame before a client useEffect flips it off.
  const serverIosShell = useServerIosShell();
  const hideBillingNav =
    serverIosShell === true ||
    (serverIosShell === null && shouldHideBillingUI());

  // On mount, collapse sidebar by default for tablet-class viewports
  // (768px ≤ width < 1280px). Covers iPad portrait (1024px), iPad Pro 11"
  // portrait (1180px), and iPad Pro 13" portrait (1024px). Desktop (≥ 1280px)
  // and tablet landscape default expanded. Mobile (< 768px) uses overlay menu.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const w = window.innerWidth;
    if (w >= 768 && w < 1280) {
      setSidebarOpen(false);
    }
  }, []);
  const [profile, setProfile] = useState<{
    userId: string;
    scopeKey: string;
    subscriptionStatus: string | null;
    businessName?: string | null;
    organizationId?: string | null;
  } | null>(null);
  const [profileLoadError, setProfileLoadError] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const logoutInFlight = useRef(false);

  // Experience mode drives Simple (default) vs Advanced sidebar nav.
  // null while loading; APPRENTICE/null => Simple, EXPERIENCED => Advanced.
  // New accounts default to Simple (see /api/user/experience-mode + the
  // isAdvancedMode resolver). Optimistic: we flip local state immediately on
  // toggle, then persist via PATCH and re-fetch reconciles on next mount.
  const [experienceMode, setExperienceMode] = useState<ExperienceMode | null>(
    null,
  );
  const [savingMode, setSavingMode] = useState(false);
  const { data: session, status } = useSession();
  const accountId = session?.user?.id;
  // Before the page in it starts anything of this person's own.
  useLayoutEffect(() => {
    if (accountId) keepOnlyInterviewCopiesOf(accountId);
  }, [accountId]);
  const organizationId = session?.user?.organizationId;
  const scopeVerified = session?.user?.organizationScopeVerified !== false;
  const profileScopeKey = JSON.stringify([
    accountId,
    organizationId,
    scopeVerified,
  ]);
  const currentProfile =
    scopeVerified && profile?.scopeKey === profileScopeKey ? profile : null;
  const subscriptionStatus = currentProfile?.subscriptionStatus ?? null;
  const router = useRouter();
  const pathname = usePathname() ?? "";

  // Close mobile menu on route change
  useEffect(() => {
    setMobileMenuOpen(false);
  }, [pathname]);

  // Fetch subscription status on mount and window focus only (not polling)
  useEffect(() => {
    let cancelled = false;
    setProfile(null);
    setProfileLoadError(null);
    const fetchSubscriptionStatus = async () => {
      try {
        const response = await fetch("/api/user/profile", {
          credentials: "include",
        });
        // Soft-handle 401 — session race; leave status unset rather than spam.
        if (response.status === 401) return;
        if (response.ok) {
          const data = await response.json();
          if (
            !cancelled &&
            accountId &&
            data.profile?.id === accountId &&
            (organizationId === undefined ||
              (data.profile.organizationId ?? null) === organizationId)
          ) {
            setProfileLoadError(null);
            setProfile({
              userId: accountId,
              scopeKey: profileScopeKey,
              subscriptionStatus: data.profile.subscriptionStatus ?? null,
              businessName: data.profile.businessName,
              organizationId: data.profile.organizationId,
            });
          }
        } else if (!cancelled) {
          const parsed = await import("@/lib/client/parse-api-error").then(
            (m) => m.parseApiError(response),
          );
          setProfileLoadError(parsed.message);
        }
      } catch (error) {
        console.error("Error fetching subscription status:", error);
        if (!cancelled) {
          setProfileLoadError(
            "Could not load account details. Billing banners may be inaccurate until you retry.",
          );
        }
      }
    };

    if (status === "authenticated" && accountId && scopeVerified) {
      fetchSubscriptionStatus();

      // Refetch on window focus (e.g., after Stripe checkout redirect)
      const handleFocus = () => fetchSubscriptionStatus();
      window.addEventListener("focus", handleFocus);

      return () => {
        cancelled = true;
        window.removeEventListener("focus", handleFocus);
      };
    }
  }, [status, accountId, organizationId, scopeVerified, profileScopeKey]);

  // Load the persisted experience mode once authenticated. Anything other than
  // an explicit EXPERIENCED opt-in resolves to Simple mode (see nav-config),
  // so a fetch failure safely degrades to the default Simple experience.
  useEffect(() => {
    setExperienceMode(null);
    if (status !== "authenticated" || !accountId) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/user/experience-mode");
        if (!res.ok) return;
        const data = (await res.json()) as { experienceMode?: ExperienceMode };
        if (!cancelled && data.experienceMode) {
          setExperienceMode(data.experienceMode);
        }
      } catch {
        // Non-fatal: leave as null => Simple mode default.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [status, accountId]);

  useEffect(() => {
    if (status === "unauthenticated") {
      router.push("/login");
    }
    // Removed auto-redirect for password change - users can access it via Settings page
  }, [status, session, router]);

  if (status === "loading") {
    return (
      <div
        className={cn(
          "min-h-screen flex items-center justify-center",
          "bg-slate-50 dark:bg-slate-950",
        )}
      >
        <div className="w-8 h-8 border-2 border-brand-harbour-400/30 border-t-brand-harbour-400 rounded-full animate-spin" />
      </div>
    );
  }

  if (status === "unauthenticated") {
    return (
      <div
        className={cn(
          "min-h-screen flex items-center justify-center",
          "bg-slate-50 dark:bg-slate-950",
        )}
      >
        <div className="w-8 h-8 border-2 border-brand-harbour-400/30 border-t-brand-harbour-400 rounded-full animate-spin" />
      </div>
    );
  }

  const handleLogout = async () => {
    if (logoutInFlight.current) return;
    logoutInFlight.current = true;
    setSigningOut(true);
    try {
      await signOutAndConfirm();
      // Not when a session only ran out: whoever it was can carry on.
      forgetInterviewCopies();
      window.location.href = "/login";
    } catch {
      toast.error("Sign-out could not be completed. Please try again.");
    } finally {
      logoutInFlight.current = false;
      setSigningOut(false);
    }
  };

  // Check if user is a Manager or Technician (they should be linked to an Admin)
  const isTeamMember =
    session?.user?.role === "MANAGER" || session?.user?.role === "USER";
  const isTechnician = session?.user?.role === "USER";
  const isAdmin = (session?.user as { role?: string })?.role === "ADMIN";
  const isManager =
    isAdmin || (session?.user as { role?: string })?.role === "MANAGER";

  // Platform staff links only: every business owner is ADMIN, so ADMIN alone
  // must not show them (pages and APIs still enforce access server-side).
  const adminNavItems: NavItem[] = platformNavHrefs({
    role: session?.user?.role,
    isPlatformOperator,
  }).map((item) => ({
    icon: ADMIN_NAV_ICONS[item.label],
    label: item.label,
    href: item.href,
    adminOnly: true,
  }));

  // Free trial users get full sidebar access; they must add their own API key in Integrations
  const fullNavItems = [
    { icon: LayoutDashboard, label: "Dashboard", href: "/dashboard" },
    {
      icon: Plus,
      label: "New Report",
      href: "/dashboard/reports/new",
      highlight: true,
    },
    { icon: FileText, label: "Reports", href: "/dashboard/reports" },
    {
      icon: ClipboardCheck,
      label: "Inspections",
      href: "/dashboard/inspections",
    },
    {
      icon: CalendarDays,
      label: "Job schedule",
      href: "/dashboard/inspections/schedule",
    },
    // RA-8523: one source (nav-config MANAGER_NAV_HREFS) for the manager items.
    ...(isManager
      ? MANAGER_NAV_HREFS.map((i) => ({
          icon: Inbox,
          label: i.label,
          href: i.href,
        }))
      : []),
    { icon: Users, label: "Clients", href: "/dashboard/clients" },
    { icon: Receipt, label: "Invoices", href: "/dashboard/invoices" },
    {
      icon: FileText,
      label: "Restoration Documents",
      href: "/dashboard/restoration-documents",
    },
    { icon: Users, label: "Team", href: "/dashboard/team" },
    {
      icon: Building2,
      label: "Contractor workspace",
      href: "/dashboard/contractors",
    },
    {
      icon: DollarSign,
      label: "Pricing Configuration",
      href: "/dashboard/pricing-config",
    },
    { icon: Calculator, label: "Quote Generator", href: "/dashboard/quote" },
    { icon: Plug, label: "Integrations", href: "/dashboard/integrations" },
    // RA-905: Webhook Logs removed from top-level nav — operational tool, not a user feature.
    // Accessible via Integrations > Webhook Logs tab for users who need it.
    { icon: Smartphone, label: "Field Mode", href: "/dashboard/field" },
    { icon: BarChart3, label: "Analytics", href: "/dashboard/analytics" },
    {
      icon: FileSearch,
      label: "Claims Analysis",
      href: "/dashboard/claims-analysis",
    },
    { icon: MessageSquare, label: "Interviews", href: "/dashboard/interviews" },
    { icon: Camera, label: "Media Library", href: "/dashboard/media" },
    // Compliance & claims — pages existed but were orphaned from the sidebar
    // even though HREF_TO_GROUP already mapped them (nav-config.ts).
    { icon: HardHat, label: "WHS", href: "/dashboard/whs" },
    { icon: FolderKanban, label: "Claims", href: "/dashboard/claims" },
    {
      icon: Library,
      label: "Cost Libraries",
      href: "/dashboard/cost-libraries",
    },
    // Hide Subscription for team members and on iOS shell (Apple 3.1.1)
    ...(isTeamMember || hideBillingNav
      ? []
      : [
          {
            icon: CreditCard,
            label: "Subscription",
            href: "/dashboard/subscription",
          },
        ]),
    // Review round 5: the same fail-closed rule as Simple mode (ADMIN only,
    // never in the iOS shell). An absent or unknown role does not see it.
    ...(fieldAddonsTabVisible({ role: session?.user?.role, hideBillingNav })
      ? [FIELD_ADDONS_NAV_ITEM]
      : []),
    { icon: Settings, label: "Settings", href: "/dashboard/settings" },
    { icon: MessageCircle, label: "Feedback", href: "/dashboard/feedback" },
    { icon: PlayCircle, label: "Tutorials", href: "/dashboard/learn" },
    { icon: HelpCircle, label: "Help & Support", href: "/dashboard/help" },
    // Platform staff section — hidden from business owners, Managers and Technicians
    ...adminNavItems,
  ];

  const fieldTechNavItems = [
    { icon: Smartphone, label: "Field Mode", href: "/dashboard/field" },
    {
      icon: ClipboardCheck,
      label: "Active Jobs",
      href: "/dashboard/inspections",
    },
    {
      icon: Plus,
      label: "New Job",
      href: "/dashboard/inspections/new",
      highlight: true,
    },
    { icon: Camera, label: "Media", href: "/dashboard/media" },
    // Mining pilot slice 6: a technician reads their own training records.
    { icon: GraduationCap, label: "My training", href: "/dashboard/training" },
    { icon: HelpCircle, label: "Help", href: "/dashboard/help" },
    { icon: Settings, label: "Account", href: "/dashboard/settings" },
  ];

  // Simple mode is the default for every non-technician user; Advanced mode is
  // opt-in via the persisted experienceMode. Technicians keep their dedicated
  // 6-item field nav regardless of mode. Admins always keep Admin destinations
  // even in Simple mode — otherwise the six Admin tools are unreachable.
  const advanced = isAdvancedMode(experienceMode);

  // The flat list used by the renderer. In Simple mode this is the short
  // plain-language set; in Advanced mode it's the existing full nav (which
  // already carries role/billing/admin gating). Technicians always get the
  // field nav. `fullNavItems` items omit highlight/special, so we widen to
  // NavItem for the shared grouping/rendering paths.
  const navItems: NavItem[] = isTechnician
    ? fieldTechNavItems
    : advanced
      ? fullNavItems
      : [
          ...buildSimpleNavItems({
            isManager,
            showFieldAddons: fieldAddonsTabVisible({
              role: session?.user?.role,
              hideBillingNav,
            }),
          }),
          ...adminNavItems,
        ];

  // Advanced mode renders the full nav grouped under section headers instead of
  // one flat 24-item list. Only computed when relevant. Simple mode with admin
  // items stays flat (short list + Admin section items).
  const advancedGroups =
    advanced && !isTechnician ? buildAdvancedNavGroups(fullNavItems) : null;

  // Toggle handler — flips Simple <-> Advanced, persists via the existing
  // PATCH endpoint. Optimistic: update local state first, revert on failure.
  const toggleExperienceMode = async () => {
    if (savingMode) return;
    const next: ExperienceMode = advanced ? "APPRENTICE" : "EXPERIENCED";
    const previous = experienceMode;
    setExperienceMode(next);
    setSavingMode(true);
    try {
      const res = await fetch("/api/user/experience-mode", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ experienceMode: next }),
      });
      if (!res.ok) throw new Error("Failed to save preference");
    } catch {
      setExperienceMode(previous);
      toast.error("Couldn't save your preference. Please try again.");
    } finally {
      setSavingMode(false);
    }
  };

  const upgradeItem = {
    icon: Crown,
    label: "Upgrade Package",
    href: "/billing/upgrade",
    highlight: true,
    special: true,
  };

  // Hide the upgrade CTA from users who already have full access. The profile
  // endpoint maps both paying subscribers and lifetime/full-access accounts to
  // an effective subscriptionStatus of "ACTIVE" (see /api/user/profile
  // effStatus), so this single check covers both. Still hidden for team members
  // and the iOS shell (Apple 3.1.1). Gated on a known (non-null) status so a
  // full-access user never sees a flash of the upgrade button before it loads.
  const showUpgradeNav =
    !isTeamMember &&
    !hideBillingNav &&
    subscriptionStatus !== null &&
    subscriptionStatus !== "ACTIVE";

  const isDemoAccount = session?.user?.email === "demo@restoreassist.app";

  // Render a single nav entry. Shared by the flat (Simple/field) list and the
  // grouped (Advanced) sections so the styling stays identical across modes.
  // Credit/API-key gate is href-based so Simple mode ("Make a Report") and
  // Advanced mode ("New Report") both enforce it — label string matching
  // previously skipped Simple mode and let users hit /reports/new ungated.
  const renderNavItem = (item: NavItem) => {
    if (item.href === "/dashboard/reports/new") {
      return (
        <button
          key={item.href}
          onClick={async () => {
            setMobileMenuOpen(false);
            try {
              const response = await fetch("/api/reports/check-credits");
              if (response.ok) {
                const data = await response.json();
                if (!data.canCreate) {
                  // RA-1842: iOS billing happens on web; do not auto-redirect.
                  // RA-7462: expired trial goes to the subscribe page, not the
                  // generic credits / pricing wall.
                  if (!hideBillingNav) {
                    router.push(resolveReportCreationPayRoute(data));
                  } else {
                    toast.error(
                      "Contact your workspace admin to manage your subscription.",
                    );
                  }
                  return;
                }
              }
              router.push(item.href);
            } catch {
              router.push(item.href);
            }
          }}
          className={cn(
            "flex items-center gap-3 px-4 py-3 rounded-lg mb-2 transition-all duration-200 group w-full text-left",
            item.highlight
              ? "bg-gradient-to-r from-blue-600 to-brand-harbour-600 text-white font-medium hover:from-blue-600 hover:to-brand-harbour-600 hover:shadow-lg hover:shadow-blue-500/30 hover:scale-[1.02]"
              : cn(
                  "text-neutral-700 dark:text-slate-300",
                  "hover:bg-neutral-100 dark:hover:bg-slate-800",
                  "hover:scale-[1.02] hover:shadow-md",
                ),
          )}
          title={!sidebarOpen ? item.label : ""}
        >
          <item.icon
            size={20}
            className={`flex-shrink-0 transition-transform duration-200 ${item.highlight ? "group-hover:scale-110 group-hover:rotate-3" : "group-hover:scale-110"}`}
          />
          {sidebarOpen && <span className="text-sm">{item.label}</span>}
        </button>
      );
    }
    const active = isNavItemActive(pathname, item.href);
    return (
      <Link
        key={item.href}
        href={item.href}
        onClick={() => setMobileMenuOpen(false)}
        aria-current={active ? "page" : undefined}
        className={cn(
          "flex items-center gap-3 px-4 py-3 rounded-lg mb-2 transition-all duration-200 group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-harbour-500 focus-visible:ring-offset-2 focus-visible:ring-offset-brand-deep",
          item.adminOnly
            ? cn(
                "text-neutral-600 dark:text-slate-500",
                "hover:bg-brand-harbour-50 dark:hover:bg-brand-harbour-950/30 hover:text-brand-harbour-700 dark:hover:text-brand-harbour-400",
                active &&
                  "bg-brand-harbour-50 dark:bg-brand-harbour-950/30 text-brand-harbour-700 dark:text-brand-harbour-400 font-medium",
                "hover:scale-[1.02]",
              )
            : item.highlight
              ? "bg-gradient-to-r from-blue-600 to-brand-harbour-600 text-white font-medium hover:from-blue-600 hover:to-brand-harbour-600 hover:shadow-lg hover:shadow-blue-500/30 hover:scale-[1.02]"
              : cn(
                  advanced
                    ? cn(
                        advancedDashboardNavIdle,
                        active && advancedDashboardNavActive,
                      )
                    : cn(
                        "text-neutral-700 dark:text-slate-300",
                        "hover:bg-neutral-100 dark:hover:bg-slate-800",
                        active &&
                          "bg-neutral-100 dark:bg-slate-800 font-medium text-neutral-900 dark:text-slate-50 ring-1 ring-inset ring-neutral-200 dark:ring-slate-700",
                      ),
                  "hover:scale-[1.02] hover:shadow-md",
                ),
        )}
        title={!sidebarOpen ? item.label : ""}
      >
        <item.icon
          size={20}
          className={`flex-shrink-0 transition-transform duration-200 ${item.highlight ? "group-hover:scale-110 group-hover:rotate-3" : "group-hover:scale-110"}`}
        />
        {sidebarOpen && <span className="text-sm">{item.label}</span>}
      </Link>
    );
  };

  return (
    <>
      <div
        className={cn(
          "min-h-screen",
          "bg-slate-50 dark:bg-slate-950",
          "text-neutral-900 dark:text-slate-50",
        )}
      >
        {/* Mobile backdrop */}
        {mobileMenuOpen && (
          <div
            className="fixed inset-0 bg-black/50 z-30 md:hidden"
            onClick={() => setMobileMenuOpen(false)}
          />
        )}

        {/* Sidebar */}
        <aside
          className={cn(
            "fixed left-0 top-0 h-screen transition-all duration-300 z-40 flex flex-col",
            advanced ? advancedDashboardSidebarShell : "bg-white dark:bg-brand-deep",
            advanced
              ? "border-r border-black/10 dark:border-white/5"
              : "border-r border-neutral-200 dark:border-slate-800",
            // Mobile: slide in/out, always w-64 when visible
            mobileMenuOpen ? "translate-x-0" : "-translate-x-full",
            "md:translate-x-0",
            // Desktop: toggle width
            sidebarOpen ? "w-64" : "md:w-20 w-64",
          )}
        >
          {/* Logo */}
          <div
            className={cn(
              "h-16 flex items-center justify-between px-4 flex-shrink-0",
              "border-b border-neutral-200 dark:border-slate-800",
            )}
          >
            {sidebarOpen && (
              <Link href="/dashboard/" className="flex items-center gap-2">
                <div className="w-8 h-8 bg-gradient-to-br from-blue-500 to-brand-harbour-500 rounded-lg flex items-center justify-center">
                  <span className="text-white font-bold text-xs">RA</span>
                </div>
                <div className="flex flex-col">
                  <span
                    className={cn(
                      "font-semibold text-sm",
                      advanced
                        ? "text-slate-900 dark:text-white"
                        : "text-neutral-900 dark:text-slate-50",
                    )}
                  >
                    RestoreAssist
                  </span>
                  <span
                    className={cn(
                      "text-[10px] font-normal leading-tight",
                      advanced
                        ? "text-brand-harbour-800/70 dark:text-brand-harbour-200/60"
                        : "text-neutral-600 dark:text-slate-400",
                    )}
                  >
                    {isTechnician
                      ? "Field tools. Fewer taps."
                      : "One System. Fewer Gaps. More Confidence."}
                  </span>
                </div>
              </Link>
            )}
            <button
              onClick={() => {
                if (
                  typeof window !== "undefined" &&
                  window.matchMedia("(max-width: 767px)").matches
                ) {
                  setMobileMenuOpen(false);
                  return;
                }
                setSidebarOpen(!sidebarOpen);
              }}
              className={cn(
                "min-h-11 min-w-11 p-1 rounded-lg transition-all duration-200 hover:scale-110 active:scale-95",
                "hover:bg-neutral-100 dark:hover:bg-slate-800",
                "text-neutral-700 dark:text-slate-300",
              )}
              title={sidebarOpen ? "Collapse sidebar" : "Expand sidebar"}
              aria-label={sidebarOpen ? "Close menu" : "Open menu"}
            >
              {sidebarOpen ? (
                <X size={20} className="transition-transform duration-200" />
              ) : (
                <Menu size={20} className="transition-transform duration-200" />
              )}
            </button>
          </div>

          {/* Navigation */}
          <nav className="flex-1 overflow-y-auto py-4 px-2">
            {advancedGroups
              ? // ADVANCED mode — full nav rendered under labelled section
                // headers instead of one flat 24-item list. Every existing
                // destination remains reachable, just grouped.
                advancedGroups.map((group) => (
                  <Fragment key={group.label}>
                    {sidebarOpen && (
                      <p
                        className={cn(
                          advanced
                            ? advancedDashboardSidebarGroupLabel
                            : "text-[10px] font-semibold uppercase tracking-widest text-neutral-600 dark:text-slate-500 mt-3 mb-1 px-2 first:mt-0",
                        )}
                      >
                        {group.label}
                      </p>
                    )}
                    {!sidebarOpen && (
                      <div className="my-2 px-2">
                        <div
                          className={cn(
                            "border-t",
                            advanced
                              ? "border-black/10 dark:border-white/10"
                              : "border-neutral-200 dark:border-slate-700",
                          )}
                        />
                      </div>
                    )}
                    {group.items.map((item) => renderNavItem(item))}
                  </Fragment>
                ))
              : // SIMPLE mode (default) and the technician field nav — flat list.
                navItems.map((item) => renderNavItem(item))}

            {/* Upgrade Package - Special styling - Hidden for full-access/active
                users, team members, and the iOS shell (Apple 3.1.1). */}
            {showUpgradeNav && (
              <Link
                href={upgradeItem.href}
                className={cn(
                  "flex items-center gap-3 px-4 py-3 rounded-lg mb-2 transition-all duration-200 group",
                  upgradeItem.special
                    ? "bg-gradient-to-r from-yellow-500 to-orange-500 text-white font-medium shadow-lg hover:shadow-yellow-500/50 hover:from-yellow-600 hover:to-orange-600 hover:scale-[1.02] hover:shadow-xl"
                    : cn(
                        "text-neutral-700 dark:text-slate-300",
                        "hover:bg-neutral-100 dark:hover:bg-slate-800",
                        "hover:scale-[1.02]",
                      ),
                )}
                title={!sidebarOpen ? upgradeItem.label : ""}
              >
                <upgradeItem.icon
                  size={20}
                  className="flex-shrink-0 transition-transform duration-200 group-hover:scale-110 group-hover:rotate-12"
                />
                {sidebarOpen && (
                  <span className="text-sm">{upgradeItem.label}</span>
                )}
              </Link>
            )}
          </nav>

          {/* User Section - Fixed at bottom */}
          <div
            className={cn(
              "border-t p-4 flex-shrink-0 space-y-2",
              "border-neutral-200 dark:border-slate-800",
            )}
          >
            {/* Simple/Advanced mode toggle. Hidden for technicians (they have a
                dedicated field nav). Flips the persisted experienceMode via
                /api/user/experience-mode. Reads "Switch to Advanced" in Simple
                mode and "Switch to Simple" in Advanced mode. */}
            {!isTechnician && (
              <button
                onClick={toggleExperienceMode}
                disabled={savingMode}
                aria-pressed={advanced}
                className={cn(
                  "w-full flex items-center gap-3 px-4 py-3 rounded-lg transition-all duration-200 hover:scale-[1.02] active:scale-[0.98] hover:shadow-md group disabled:opacity-60 disabled:cursor-not-allowed disabled:hover:scale-100",
                  advanced
                    ? advancedDashboardModeToggleActive
                    : cn(
                        "text-neutral-700 dark:text-slate-300",
                        "hover:bg-neutral-100 dark:hover:bg-slate-800",
                      ),
                )}
                title={
                  !sidebarOpen
                    ? advanced
                      ? "Switch to Simple"
                      : "Switch to Advanced"
                    : ""
                }
              >
                <Activity
                  size={20}
                  className="flex-shrink-0 transition-transform duration-200 group-hover:scale-110"
                />
                {sidebarOpen && (
                  <span className="text-sm">
                    {advanced ? "Switch to Simple" : "Switch to Advanced"}
                  </span>
                )}
              </button>
            )}
            <button
              onClick={handleLogout}
              disabled={signingOut}
              className={cn(
                "w-full flex items-center gap-3 px-4 py-3 rounded-lg transition-all duration-200 hover:scale-[1.02] active:scale-[0.98] hover:shadow-md group",
                "text-neutral-700 dark:text-slate-300",
                "hover:bg-neutral-100 dark:hover:bg-slate-800",
              )}
              title="Logout"
            >
              <LogOut
                size={20}
                className="flex-shrink-0 transition-transform duration-200 group-hover:scale-110 group-hover:rotate-12"
              />
              {sidebarOpen && <span className="text-sm">Logout</span>}
            </button>
          </div>
        </aside>

        {/* Main Content */}
        <div
          className={cn(
            "transition-all duration-300",
            // Mobile: no margin (sidebar is overlay)
            "ml-0",
            // Desktop: margin matches sidebar width
            sidebarOpen ? "md:ml-64" : "md:ml-20",
          )}
        >
          {/* SP-3 T16 / RA-7465 — trial-countdown banner. Must live in this
              offset column, not as a sibling of the fixed sidebar. The
              sidebar is `fixed left-0 top-0 h-screen z-40` and `w-64` when
              expanded; mounting the banner above it left "Upgrade now"
              under the sidebar header, which swallowed pointer events at
              1280x720. */}
          {/* Top Bar */}
          <header
            className={cn(
              "sticky top-0 z-20 flex h-14 items-center justify-between gap-3 border-b px-3 sm:px-4 md:px-6",
              "border-neutral-200 bg-white/95 backdrop-blur dark:border-slate-800 dark:bg-slate-950/95",
            )}
          >
            <button
              onClick={() => setMobileMenuOpen(true)}
              className={cn(
                "mr-1 min-h-11 min-w-11 rounded-lg p-2 md:hidden",
                "text-neutral-700 hover:bg-neutral-100 dark:text-slate-300 dark:hover:bg-slate-800",
              )}
              aria-label="Open menu"
            >
              <Menu size={22} />
            </button>

            <div className={cn("min-w-11 flex-1 max-w-md lg:max-w-xl", isTechnician && "@container")}>
              {isTechnician ? (
                <Link
                  href="/dashboard/field"
                  aria-label="Field Mode"
                  className="inline-flex min-h-11 min-w-11 items-center justify-center gap-2 whitespace-nowrap rounded-lg border border-neutral-200 px-3 py-2 text-sm font-medium text-neutral-800 hover:bg-neutral-50 dark:border-slate-700 dark:text-slate-100 dark:hover:bg-slate-800"
                >
                  <Smartphone className="h-4 w-4" />
                  <span className="hidden @min-[8.5rem]:inline">Field Mode</span>
                </Link>
              ) : (
                <GlobalSearch />
              )}
            </div>

            {/* The sync badge is the only part that gives way; the buttons keep their size (RA-9198). */}
            <div className="flex min-w-0 items-center gap-2 sm:gap-3">
              <button
                type="button"
                aria-label="Search help"
                title="Search help"
                onClick={() => window.dispatchEvent(new CustomEvent("open-help-search"))}
                className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-neutral-700 hover:bg-neutral-100 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <HelpCircle size={20} aria-hidden />
              </button>
              <NirSyncStatusBadge />
              <div
                className={cn(
                  "flex shrink-0 items-center gap-2 border-l pl-2 sm:gap-3 sm:pl-4",
                  "border-neutral-200 dark:border-slate-700",
                )}
              >
                {/* Hidden on tablets: the open sidebar leaves no room (RA-9198). */}
                <div className="hidden text-right sm:block md:hidden lg:block">
                  <p className="max-w-[11rem] truncate text-sm font-medium text-neutral-900 dark:text-slate-50 lg:max-w-[14rem]">
                    {session?.user?.name}
                  </p>
                  <p className="max-w-[11rem] truncate text-xs text-neutral-600 dark:text-slate-400 lg:max-w-[14rem]">
                    {session?.user?.email}
                  </p>
                </div>
                <AccountMenu
                  email={session?.user?.email ?? ""}
                  name={session?.user?.name}
                  organizationId={currentProfile?.organizationId}
                  businessName={currentProfile?.businessName}
                  onLogout={handleLogout}
                  busy={signingOut}
                />
              </div>
            </div>
          </header>
          {accountBar}

          {/* Trial / demo sit under the search bar so a cream banner cannot
              open a white gap above the header (RA-7465 still keeps them
              in this offset column, not under the fixed sidebar). */}
          {profileLoadError ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-center gap-3 border-b border-amber-500/30 bg-amber-50 dark:bg-amber-950/80 px-4 py-2 text-sm text-amber-900 dark:text-amber-100"
            >
              <span>{profileLoadError}</span>
              <button
                type="button"
                className="rounded-md border border-amber-600/50 dark:border-amber-400/50 px-2 py-0.5 text-xs font-medium hover:bg-amber-100 dark:hover:bg-amber-900/60"
                onClick={() => {
                  if (
                    status === "authenticated" &&
                    accountId &&
                    scopeVerified
                  ) {
                    void fetch("/api/user/profile", { credentials: "include" })
                      .then(async (response) => {
                        if (response.ok) {
                          const data = await response.json();
                          if (
                            data.profile?.id === accountId &&
                            (organizationId === undefined ||
                              (data.profile.organizationId ?? null) ===
                                organizationId)
                          ) {
                            setProfileLoadError(null);
                            setProfile({
                              userId: accountId,
                              scopeKey: profileScopeKey,
                              subscriptionStatus:
                                data.profile.subscriptionStatus ?? null,
                              businessName: data.profile.businessName,
                              organizationId: data.profile.organizationId,
                            });
                          }
                        }
                      })
                      .catch(() => {});
                  }
                }}
              >
                Retry
              </button>
            </div>
          ) : null}
          {!hideBillingNav && <TrialCountdownBanner />}
          {isDemoAccount && (
            <div
              role="status"
              aria-live="polite"
              className="w-full bg-amber-500 text-amber-950 text-sm font-medium text-center px-4 py-2"
            >
              DEMO MODE — you're signed in as the sample account. Data shown is
              illustrative; changes are shared with other demo viewers.
            </div>
          )}

          {/* RA-1241 — persistent trial-countdown banner. Silent unless
              subscriptionStatus === TRIAL + daysRemaining set. Dismissible
              per-session. Escalates amber → orange → red at ≤3d and ≤1d. */}
          <TrialBanner />

          {/* Missing-AI-key guidance — report generation 402s without BYOK.
              Persistent across dashboard routes; silent until status resolves. */}
          <AiProviderBanner />

          {/* PAST_DUE dunning banner — RA-1244; hidden in iOS shell (3.1.1) */}
          {!hideBillingNav && <PastDueBanner status={subscriptionStatus} />}

          {/* Cancellation countdown — RA-1256; hidden in iOS shell (3.1.1) */}
          {!hideBillingNav && <CancellationCountdownBanner />}

          {/* Page Content */}
          <main
            className={cn(
              "relative isolate mx-auto max-w-9xl space-y-6 overflow-x-hidden px-3 py-4 sm:px-4 sm:py-6 lg:px-6",
              "bg-background dark:bg-slate-950",
            )}
          >
            <div aria-hidden className={simpleDashboardMeshGradient} />
            {/* RA-1569 adoption — auto-crumbs derived from the URL.
                Hidden on /dashboard itself (one segment); visible on
                every deeper route. Detail pages can pass an override
                via the `labels` prop when they know the entity
                name; by default the slug map in lib/breadcrumb-labels
                renders friendly text plus a short-hash fallback for
                cuids so the trail never shows a raw 25-char id. */}
            <MobilePullToRefresh>
              <div className="relative min-w-0">
                {!isTechnician && advanced && (
                  <p className="mb-4 text-xs font-medium text-muted-foreground">
                    <span className="text-brand-harbour-700 dark:text-brand-harbour-400">
                      Advanced workspace
                    </span>
                    {" — "}
                    Full nav grouped by Jobs, Billing, Compliance, Insights, and
                    Setup.
                  </p>
                )}
                <AutoBreadcrumbs className="text-xs" />
                <SimpleWorkspaceContext.Provider
                  value={
                    !isTechnician && experienceMode !== null && !advanced
                      ? {
                          switchToAdvanced: () => void toggleExperienceMode(),
                          switching: savingMode,
                        }
                      : null
                  }
                >
                  {children}
                </SimpleWorkspaceContext.Provider>
              </div>
            </MobilePullToRefresh>
          </main>
        </div>
      </div>
      {/* Chatbot */}
      <Chatbot />
      {/* What's New — shown once per release after login */}
      <WhatsNewModal />
      {/* Product tour — RA-1238, auto-fires once for new users */}
      <ProductTour />
      {/* SP-3 T16 — credit-exhaustion modal. Listens for the
          `credit-exhausted` event; self-portals via fixed positioning. */}
      {!hideBillingNav && <CreditExhaustModal />}
      {/* Opened from the Search help button. Ctrl/Cmd+K belongs to GlobalSearch. */}
      <HelpSearchModal />
    </>
  );
}
