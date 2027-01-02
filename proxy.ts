import { isPassthrough, negotiatePublicMarkdown } from "@/lib/agent/markdown-negotiation";
import { TRIAL_SEAT_ENDED_MESSAGE } from "@/lib/billing/trial-seat-copy";
import { NextResponse, type NextRequest } from "next/server";
import { getToken } from "next-auth/jwt";
import { sessionCookieName } from "@/lib/auth/session-cookie";
import { applyRateLimitEdge } from "@/lib/rate-limiter-edge";
import { isIosShellUserAgent } from "@/lib/capacitor";
import {
  ADDON_PREVIEW_REFUSAL,
  addonPreviewCookieIsFor,
  hasAddonPreviewCookie,
  refusedInPreview,
} from "@/lib/billing/addon-preview-guard";
import {
  hardPaywallUpgradeRoute,
  shouldLockDashboardForSubscription,
} from "@/lib/billing/trial-expired-pay-route";

/**
 * Middleware handles two orthogonal slices:
 *
 *   1. `/dashboard/*` — RA-1259 onboarding gate for Google OAuth signups.
 *   2. `/api/*` mutations — RA-1540 default IP rate-limit baseline.
 *
 * Both are matched via the exported `config.matcher`; dispatch happens
 * by path prefix + method inside `proxy()`.
 */

// RA-1540 — default cap for any /api/* mutation (POST/PATCH/PUT/DELETE).
// Routes that need stricter limits call `applyRateLimit` inside their
// handler with a narrower key (user id, tighter window). Those per-route
// limits STILL apply — middleware runs first, route runs second; both
// caps must pass. Intentionally generous so legitimate clients aren't
// throttled. Public endpoints (webhooks, signup) override via their own
// stricter limits today; the middleware just catches unrated routes.
const API_DEFAULT_WINDOW_MS = 60 * 1000;
const API_DEFAULT_MAX = 120;
const API_MUTATION_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);

// Paths the middleware should NOT rate-limit — external systems that
// legitimately fire bursts (Stripe/Xero retries), or routes that handle
// their own tighter caps including fail-closed Upstash behaviour and
// should be exempt from the middleware's permissive baseline.
const API_RATE_LIMIT_SKIP = [
  "/api/webhooks/", // inbound webhooks — providers retry with bursts
  "/api/auth/", // NextAuth internal endpoints manage their own flow
];

function shouldSkipApiRateLimit(pathname: string): boolean {
  return API_RATE_LIMIT_SKIP.some((prefix) => pathname.startsWith(prefix));
}

// Prefixes that require an authenticated session. Anything matched by the
// route-level `config.matcher` below that ALSO matches one of these prefixes
// triggers the unauth → /login redirect with a `?callbackUrl=` carrying the
// originally-requested path (RA-1376 / Punch-list P1 #16).
//
// `/invite/*` and `/sign/*` are intentionally NOT here — those URLs are
// token-protected (the token in the path is the credential), so an
// unauthenticated visitor is the expected case. Homeowners who receive a
// signing link have no RestoreAssist account (RA-7583).
const LOGIN_GATE_PREFIXES = [
  "/dashboard/",
  "/dashboard",
  "/reports/",
  "/reports",
  "/compliance/",
  "/compliance",
];

function requiresLogin(pathname: string): boolean {
  return LOGIN_GATE_PREFIXES.some(
    (prefix) =>
      pathname === prefix || pathname.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`),
  );
}

// `/reports/<id>/view?token=<t>` — the homeowner's share link (RA-7635).
//
// `/reports` stays gated as a whole; this is the single exempt URL shape. The
// owner mints the link from POST /api/reports/[id]/share-link, which signs an
// HMAC insurer token scoped to one report. A homeowner has no RestoreAssist
// account, so the login gate turned their link into a /login redirect.
//
// The token in the query is the credential, exactly as the path token is for
// /sign and /invite. Middleware deliberately does NOT verify it — authority
// for that lives in app/reports/[id]/view/page.tsx, which checks the HMAC
// resolves to THIS report id and renders a generic notFound() otherwise, so a
// token for one report cannot open another. That page also sends robots
// noindex, and public/robots.txt does not Disallow /reports, so the crawler
// can still read the directive.
//
// Anchored to exactly three segments: no token means still gated, and no other
// path under /reports is matched.
const PUBLIC_TOKENED_REPORT_VIEW = /^\/reports\/[^/]+\/view\/?$/;

function isPublicTokenedReportView(req: NextRequest, pathname: string): boolean {
  return (
    PUBLIC_TOKENED_REPORT_VIEW.test(pathname) &&
    (req.nextUrl.searchParams.get("token") ?? "") !== ""
  );
}

// Paths that bypass the setup gate even when the flag is on.
const SETUP_GATE_BYPASS = [
  "/setup",
  "/api/setup/",
  "/api/auth/",
  "/api/cron/",
  "/login",
  "/signup",
  "/portal/login",
  "/portal/signup",
  // An invitee joins someone else's workspace: they never complete /setup of
  // their own, so the invite page and its token-scoped APIs must stay
  // reachable for a signed-in (e.g. Google) invitee without setupCompletedAt.
  "/invite/",
  "/api/invites/",
  "/onboarding/",
  "/_next/",
  "/favicon",
  "/icon",
  "/apple-icon",
  "/manifest",
  "/sitemap",
  "/robots",
];

// The public MCP endpoint. It reads no session and returns product facts only,
// so the account gates (setup, preview, offline replay, ended seat) do not apply
// to it, whatever cookie the caller happens to send. Matched exactly: anything
// else under /api/ keeps every gate. The host check and the baseline rate limit
// run before this exemption and still apply.
const PUBLIC_MCP_PATH = "/api/mcp";

// Pages the setup wizard itself links out to. Each traces to one control on
// /setup, and every one of them 307s straight back to /setup without an entry
// here — turning the wizard's own remedies into dead ends:
//   - /dashboard/subscription           IntegrationsCard "View add-ons" / "View plans"
//   - /dashboard/integrations           IntegrationsCard "Set up Ascora" (API-key provider)
//   - /dashboard/settings/ai-providers  IntegrationsCard "Manage AI keys"
//
// These are matched on a segment boundary rather than added to
// SETUP_GATE_BYPASS, whose plain `startsWith` would also admit a future
// sibling such as /dashboard/subscription-audit. The prefix list cannot be
// tightened wholesale: entries like "/favicon" and "/icon" exist precisely to
// match "/favicon.ico" and "/icon-192.png".
const SETUP_WIZARD_DESTINATIONS = [
  "/dashboard/subscription",
  "/dashboard/addons",
  "/dashboard/success",
  "/dashboard/integrations",
  "/dashboard/settings/ai-providers",
];

// Exact API dependencies of the three destinations above. Keeping these as
// exact paths (rather than broad prefixes) prevents an incomplete workspace
// from using the setup funnel to bypass unrelated operational APIs. Every
// route still performs its own session, workspace and entitlement checks.
const SETUP_WIZARD_API_DESTINATIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  "/api/subscription": new Set(["GET"]),
  "/api/subscription/portal": new Set(["POST"]),
  "/api/create-checkout-session": new Set(["POST"]),
  "/api/reactivate-subscription": new Set(["POST"]),
  "/api/addons/catalog": new Set(["GET"]),
  "/api/addons/checkout": new Set(["POST"]),
  "/api/addons/verify": new Set(["POST"]),
  "/api/verify-subscription": new Set(["POST"]),
  "/api/check-active-subscription": new Set(["POST"]),
  "/api/user/profile": new Set(["GET"]),
  "/api/user/cloud-mirror": new Set(["GET"]),
  "/api/integrations": new Set(["GET", "POST"]),
  "/api/ascora/connect": new Set(["GET", "POST"]),
  "/api/dr-nrpg/connect": new Set(["GET", "POST"]),
  "/api/onboarding/status": new Set(["GET"]),
  // The terms page sits behind /setup for a Google or Apple owner; a redirect
  // here would strand them on it.
  "/api/onboarding/account-type": new Set(["POST"]),
  "/api/pricing-config": new Set(["GET"]),
  "/api/workspace/status": new Set(["GET"]),
  "/api/workspace/provider-connections": new Set(["GET", "POST", "DELETE"]),
  "/api/workspace/provider-connections/validate": new Set(["POST"]),
};

function isWizardDestination(pathname: string): boolean {
  return SETUP_WIZARD_DESTINATIONS.includes(pathname);
}

function isSetupOAuthRoute(pathname: string, method: string): boolean {
  if (
    method === "GET" &&
    [
      "/api/oauth/google-drive/status",
      "/api/oauth/google-drive/start",
      "/api/oauth/google-drive/callback",
      "/api/oauth/microsoft-onedrive/status",
      "/api/oauth/microsoft-onedrive/start",
      "/api/oauth/microsoft-onedrive/callback",
    ].includes(pathname)
  ) {
    return true;
  }

  const match = pathname.match(
    /^\/api\/integrations\/oauth\/(xero|myob|quickbooks|servicem8)\/(connect|callback)$/,
  );
  if (!match) return false;
  return match[2] === "connect" ? method === "POST" : method === "GET";
}

function shouldBypassSetupGate(pathname: string, method: string): boolean {
  // Exact match for /setup (without trailing slash)
  if (pathname === "/setup") return true;
  if (pathname === PUBLIC_MCP_PATH) return true;
  // Exact paths: a client unsubscribing has no account here, and a mail
  // client's one-click POST carries no session. Neither can go to /setup.
  if (pathname === "/pulse/unsubscribe" || pathname === "/api/pulse/unsubscribe") {
    return true;
  }
  // Exact path: the emailed trial feedback form works without signing in.
  if (pathname === "/trial-feedback") return true;
  return (
    SETUP_GATE_BYPASS.some((prefix) => pathname.startsWith(prefix)) ||
    isWizardDestination(pathname) ||
    SETUP_WIZARD_API_DESTINATIONS[pathname]?.has(method) === true ||
    isSetupOAuthRoute(pathname, method)
  );
}

// SP-3 T15 — paths that bypass the hard-paywall redirect even when the
// user's trial has expired. Upgrade flow + billing webhooks + auth pages
// must remain reachable so the user can actually pay.
const HARD_PAYWALL_WHITELIST = [
  "/billing/upgrade",
  "/billing/success",
  "/api/billing",
  "/api/webhooks/stripe",
  "/api/auth",
  "/logout",
  "/pricing",
] as const;

function isHardPaywallWhitelisted(pathname: string): boolean {
  return (
    HARD_PAYWALL_WHITELIST.some((p) => pathname.startsWith(p)) ||
    pathname === "/dashboard/subscription" ||
    pathname === "/dashboard/success" ||
    pathname === "/dashboard/pricing"
  );
}

// RA-4984 / RA-7439 / RA-7462 — JWT-claim-driven dashboard lockout.
// Edge-safe: reads subscriptionStatus / trialEndsAt / lifetimeAccess from
// the JWT stamped in lib/auth.ts. Defense-in-depth only — the API-route
// subscription gate remains the authoritative revenue check.
//
// Soft-gate (NOT blocked): lifetime, ACTIVE, TRIAL (including expired),
// EXPIRED (trial sweep), and tokens missing the claim (legacy JWT).
// Hard-lock: CANCELED, PAST_DUE, and any other paid-account failure.
function shouldHardPaywall(token: {
  subscriptionStatus?: string | null;
  trialEndsAt?: string | null;
  lifetimeAccess?: boolean | null;
}): boolean {
  return shouldLockDashboardForSubscription(token);
}

/**
 * Paths the proxy gated before the agent-readiness catch-all was added.
 * Every other path returns next() immediately, so the setup wizard and the
 * login gate do not start applying to marketing pages.
 */
const LEGACY_EXACT = new Set([
  "/",
  "/dashboard",
  "/reports",
  "/compliance",
  "/sign",
  "/signup",
  "/setup",
  "/api",
  "/invite",
]);
const LEGACY_PREFIXES = [
  "/dashboard/",
  "/reports/",
  "/compliance/",
  "/sign/",
  "/invite/",
  "/setup/",
  "/api/",
];

/**
 * Next's matcher also runs the proxy for the data forms of a matched page:
 * /_next/data/<build>/dashboard.json, /dashboard.json, /dashboard.rsc and
 * /dashboard.segments/<segment>.segment.rsc are all /dashboard, and "/" answers
 * as /index. proxy() turns every path into its page path once, before the first
 * gate, so no gate can tell the forms apart. The last .rsc is optional because
 * Next drops it before calling the proxy. proxy-legacy-coverage.test.ts pins
 * this list to Next's own, and fails if an upgrade adds a form.
 */
const PAGE_FORM =
  /^(?:\/_next\/data\/[^/]+)?(\/.*?)(?:\.json|\.rsc|\.segments\/.+\.segment(?:\.rsc)?)?$/;

function matcherPagePath(pathname: string): string {
  // A .json name under /api/ is its own route, not the data form of a page.
  if (pathname.startsWith("/api/")) return pathname;
  const page = PAGE_FORM.exec(pathname)?.[1] ?? pathname;
  return page === "/index" ? "/" : page;
}

export function isLegacyProxyPath(pathname: string): boolean {
  const page = matcherPagePath(pathname);
  if (LEGACY_EXACT.has(page)) return true;
  return LEGACY_PREFIXES.some((prefix) => page.startsWith(prefix));
}

/** HTML for a URL that can also be markdown must vary on Accept. */
function continueHtml(pathname: string): NextResponse {
  const response = NextResponse.next();
  if (isPassthrough(pathname)) return response;
  const existing = response.headers.get("Vary");
  const parts = (existing ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.some((part) => part.toLowerCase() === "accept")) {
    parts.push("Accept");
  }
  response.headers.set("Vary", parts.join(", "));
  return response;
}

function markdownResponse(req: NextRequest, pathname: string): NextResponse | null {
  const negotiated = negotiatePublicMarkdown({
    method: req.method,
    accept: req.headers.get("accept"),
    pathname,
  });
  if (!negotiated) return null;
  return new NextResponse(negotiated.body, {
    status: negotiated.status,
    headers: negotiated.headers,
  });
}

export async function proxy(req: NextRequest) {
  const pathname = matcherPagePath(req.nextUrl.pathname);

  // Compatibility for invitation links issued by the retired signup flow.
  // The public registration endpoint always creates a new ADMIN + organisation,
  // so an invitation token must never be allowed to continue through /signup.
  // Canonical invite acceptance is token-scoped at /invite/[token]. Invalid or
  // duplicated query tokens are sent to the same fail-closed invite surface.
  if (pathname === "/signup" && req.nextUrl.searchParams.has("invite")) {
    const inviteTokens = req.nextUrl.searchParams.getAll("invite");
    const token = inviteTokens.length === 1 ? inviteTokens[0].trim() : "";
    const url = req.nextUrl.clone();
    url.pathname = /^[a-f0-9]{48}$/i.test(token)
      ? `/invite/${token}`
      : "/invite/invalid";
    url.search = "";
    return NextResponse.redirect(url, 307);
  }

  // DigitalOcean also assigns a public origin hostname. When this deployment
  // explicitly configures ALLOWED_APP_HOSTS, refuse every other Host before
  // auth or rate-limit code runs; otherwise callers could bypass Cloudflare
  // and forge proxy-specific client-IP headers at the origin.
  const allowedHosts = (process.env.ALLOWED_APP_HOSTS ?? "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  if (allowedHosts.length > 0) {
    const requestHost = (req.headers.get("host") ?? "")
      .split(":", 1)[0]
      .toLowerCase();
    if (!allowedHosts.includes(requestHost)) {
      return new NextResponse("Misdirected Request", { status: 421 });
    }
  }

  // A trial email's own link. Its signature is the authority, not who is signed in
  // in this browser, and a request to stop the emails is never refused. So none of
  // the gates or the shared limit below apply; the route keeps its own limits.
  if (pathname === "/api/trial-feedback") return NextResponse.next();

  // Apple 3.1.1: the iOS shell (request user-agent token, see BillingGate)
  // bypasses the marketing home, web sign-up and trial entry points.
  // /report-check offers a trial after the last answer. Invite links still pass.
  if (
    (pathname === "/" ||
      pathname === "/signup" ||
      pathname === "/report-check" ||
      pathname === "/start" ||
      pathname === "/trial") &&
    isIosShellUserAgent(req.headers.get("user-agent"))
  ) {
    const url = req.nextUrl.clone();
    url.pathname = "/login";
    url.search = "";
    return NextResponse.redirect(url, 307);
  }

  // The catch-all matcher below exists so an unknown path can answer a
  // markdown 404. It must not extend the login or setup gates to pages
  // they did not previously see.
  const gated = isLegacyProxyPath(pathname);

  // ── Setup wizard gate — FIRST check, flag-guarded (Phase 6, Task 18) ────────
  // Safety lever: read env at request time so the flag can be toggled without
  // redeploying. If the flag is off, this entire block is completely inert.
  const SETUP_WIZARD_ENABLED = process.env.SETUP_WIZARD_ENABLED === "true";
  if (
    gated &&
    SETUP_WIZARD_ENABLED &&
    !shouldBypassSetupGate(pathname, req.method.toUpperCase())
  ) {
    const token = await getToken({ req, secret: process.env.NEXTAUTH_SECRET, cookieName: sessionCookieName() });
    // The wizard belongs to the owner: staff join a business someone else set
    // up, so they skip it. A missing or empty role is still gated.
    const role = (token as { role?: string } | null)?.role;
    const isStaff = role === "USER" || role === "MANAGER";
    if (token && !isStaff && !(token as any).setupCompletedAt) {
      const url = req.nextUrl.clone();
      url.pathname = "/setup";
      url.search = "";
      return NextResponse.redirect(url, 307);
    }
  }

  // Agents that ask for text/markdown get a document (or a markdown 404)
  // instead of the HTML shell. This runs after the setup gate, so an owner
  // who has not finished setup is sent to /setup whatever the client accepts,
  // and before the remaining gates, which only guard paths markdown never
  // answers (PASSTHROUGH_PREFIXES).
  const markdown = markdownResponse(req, pathname);
  if (markdown) return markdown;
  if (!gated) return continueHtml(pathname);

  // ── /api/* mutations — apply default IP rate-limit (RA-1540) ────────────────
  if (
    pathname.startsWith("/api/") &&
    API_MUTATION_METHODS.has(req.method.toUpperCase()) &&
    !shouldSkipApiRateLimit(pathname)
  ) {
    const limited = applyRateLimitEdge(req, {
      windowMs: API_DEFAULT_WINDOW_MS,
      maxRequests: API_DEFAULT_MAX,
      prefix: "api:mw",
    });
    if (limited) return limited;
    // Fall through — route handler executes; any route-level
    // applyRateLimit it calls layers on top.
  }

  if (pathname === PUBLIC_MCP_PATH) return NextResponse.next();

  // RA-8667 item 2: while "Preview as customer" is on for this account, nothing
  // starts or changes, whatever a screen does. It refuses before any route runs.
  // The cookie only takes rights away, so it needs no operator check. The paused
  // header makes offline queues hold, not discard, their writes.
  if (
    hasAddonPreviewCookie(req.headers) &&
    refusedInPreview(req.method, pathname)
  ) {
    const token = await getToken({ req, secret: process.env.NEXTAUTH_SECRET, cookieName: sessionCookieName() });
    if (token?.sub && addonPreviewCookieIsFor(req.headers, token.sub)) {
      return NextResponse.json(
        { error: { code: "FEATURE_UNAVAILABLE", message: ADDON_PREVIEW_REFUSAL } },
        { status: 423, headers: { "x-restoreassist-offline-paused": "1" } },
      );
    }
  }

  // Check the host and mutation budget before replay validation can perform
  // auth/database work. This header only restricts authority; route auth,
  // CSRF and tenant checks still apply to every accepted replay.
  if (pathname.startsWith("/api/") && req.headers.has("x-restoreassist-offline-owner")) {
    const { guardOfflineReplay } = await import("@/lib/offline/server-boundary");
    const refused = await guardOfflineReplay(req);
    if (refused) return refused;
  }

  // A technician on a free trial seat stops at day 15 until the owner pays. Their
  // work stays. The paused header makes offline queues hold, not discard, writes.
  const apiMutation =
    pathname.startsWith("/api/") &&
    API_MUTATION_METHODS.has(req.method.toUpperCase()) &&
    !pathname.startsWith("/api/auth/");
  if (apiMutation || pathname.startsWith("/dashboard")) {
    const token = await getToken({ req, secret: process.env.NEXTAUTH_SECRET, cookieName: sessionCookieName() });
    const seat = token as { sub?: string; seatLocked?: boolean; seatUnknown?: boolean } | null;
    let seatLocked = seat?.seatLocked === true;
    if (seat?.sub && seat.seatUnknown) {
      // The session could not read the seats, so its answer may be old either way.
      try {
        const { isSeatLockedFor } = await import("@/lib/billing/seat-lock-check");
        seatLocked = await isSeatLockedFor(seat.sub);
      } catch {
        // Nothing can be saved while the database is out of reach, so nothing is lost.
        if (apiMutation) {
          return NextResponse.json(
            {
              error: {
                code: "SERVICE_UNAVAILABLE",
                message: "We couldn't check your technician seat just now. Nothing was saved. Try again in a minute.",
              },
            },
            { status: 503, headers: { "Retry-After": "60", "x-restoreassist-offline-paused": "1" } },
          );
        }
      }
    }
    if (seatLocked) {
      if (apiMutation) {
        return NextResponse.json(
          { error: { code: "PAYMENT_REQUIRED", message: TRIAL_SEAT_ENDED_MESSAGE } },
          { status: 402, headers: { "x-restoreassist-offline-paused": "1" } },
        );
      }
      const url = req.nextUrl.clone();
      url.pathname = "/seat-required";
      url.search = "";
      return NextResponse.redirect(url, 307);
    }
  }

  // ── Unauth → /login redirect for protected surfaces (P1 #16) ────────────────
  // Preserves the originally-requested path via `?callbackUrl=`. The login
  // page validates the value against a same-origin allowlist before honouring
  // it post-sign-in (see lib/auth/safe-callback-url.ts).
  // The tokened report view is checked at each gate rather than inside
  // requiresLogin() on purpose: a future caller that forgets the exemption
  // over-gates the homeowner, which breaks a feature. Folding it into
  // requiresLogin() would instead hand the exemption to whatever that new
  // caller guards. Fail closed.
  if (requiresLogin(pathname) && !isPublicTokenedReportView(req, pathname)) {
    const token = await getToken({
      req,
      secret: process.env.NEXTAUTH_SECRET,
      cookieName: sessionCookieName(),
    });
    if (!token?.sub) {
      const url = req.nextUrl.clone();
      url.pathname = "/login";
      url.search = `?callbackUrl=${encodeURIComponent(pathname + (req.nextUrl.search || ""))}`;
      return NextResponse.redirect(url, 307);
    }
    // ── /dashboard and descendants — onboarding gate (RA-1259) ──────────────────
    if (pathname === "/dashboard" || pathname.startsWith("/dashboard/")) {
      const needsOnboarding = Boolean((token as any).needsOnboarding);
      const isActiveSetupWizardDestination =
        SETUP_WIZARD_ENABLED &&
        !(token as any).setupCompletedAt &&
        isWizardDestination(pathname);
      if (needsOnboarding && !isActiveSetupWizardDestination) {
        const url = req.nextUrl.clone();
        url.pathname = "/onboarding/account-type";
        url.search = "";
        return NextResponse.redirect(url);
      }
      // Onboarded users must continue to the revenue gate below. Returning
      // here would bypass the hard paywall for every nested dashboard route.
    }
  }

  // ── Hard-paywall — JWT-claim driven (RA-4984, restores SP-3 T15) ───────────
  // Defense-in-depth only — the authoritative revenue check is the
  // API-route subscription gate (CLAUDE.md rule #5). Edge-runtime safe:
  // reads subscriptionStatus / trialEndsAt / lifetimeAccess directly
  // from the JWT stamped in lib/auth.ts jwt(); no Prisma call.
  if (
    requiresLogin(pathname) &&
    !isPublicTokenedReportView(req, pathname) &&
    !isHardPaywallWhitelisted(pathname)
  ) {
    const token = await getToken({ req, secret: process.env.NEXTAUTH_SECRET, cookieName: sessionCookieName() });
    if (token && shouldHardPaywall(token as any)) {
      const target = hardPaywallUpgradeRoute(token as { subscriptionStatus?: string | null });
      const url = req.nextUrl.clone();
      const parsed = new URL(target, req.nextUrl.origin);
      url.pathname = parsed.pathname;
      url.search = parsed.search;
      return NextResponse.redirect(url, 307);
    }
  }

  return continueHtml(pathname);
}

export const config = {
  matcher: [
    // Apple 3.1.1: the iOS shell launches at "/" and is sent to /login.
    "/",
    // Authenticated surfaces — match BOTH the bare path AND `:path*` so the
    // middleware fires on /dashboard as well as /dashboard/foo. Next.js's
    // path-to-regexp does NOT treat `:path*` as zero-or-more for the
    // top-level segment — `/dashboard/:path*` only matches /dashboard/x,
    // not bare /dashboard. Missing the bare path produced a 3-day prod
    // sign-in loop: OAuth callback redirected to /dashboard, middleware
    // skipped, the page rendered, client-side useSession() saw no session
    // (because the JWT route also wasn't running its gate), and bounced
    // the user back to /login. Repeat indefinitely.
    "/dashboard",
    "/dashboard/:path*",
    "/reports",
    "/reports/:path*",
    "/compliance",
    "/compliance/:path*",
    "/sign",
    "/sign/:path*",
    "/signup",
    "/invite/:path*",
    "/setup",
    "/setup/:path*",
    // RA-1540 — baseline rate-limit on all /api/*. The middleware itself
    // filters to mutation methods; GETs pass through without overhead.
    "/api/:path*",
    // Markdown negotiation, including a markdown body for unknown paths.
    // /offline stays outside this pattern: the service worker precaches it
    // signed-out, and a gate in front of it serves a bare error instead of
    // the offline page. Files with an extension are left to the static host,
    // so a missing /name.ext keeps the static host's own 404.
    "/((?!_next/static|_next/image|offline(?:/|$)|favicon.ico|.*\\..*).*)",
  ],
};
