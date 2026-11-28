// The one home for "what are RestoreAssist's sections" in the section test programme.
// Read by check-matrix.mjs (the matrix must have a row for each), vitest-by-section.mjs
// (sorts every unit-test file into a section) and stress.mjs (each section's load scenario).
//
// Sections are listed in priority order: the sections paying clients use most come first.
// A test file belongs to the FIRST section whose pattern matches its repository path, so
// the more specific sections (portal, add-ons, billing, sketch) sit above the broad ones.

// The iOS shell's user-agent, as e2e/ios-billing-gates.spec.ts sends it.
export const IOS_SHELL_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 RestoreAssistIOSShell";

export const TEST_TYPES = ["stress", "capability", "product", "packages", "systems", "walkthrough"];

export const TEST_TYPE_MEANING = {
  stress: "The section's main endpoints under concurrent load, with a stated load, pass threshold and measured result.",
  capability: "Each function and route handler of the section does what it says (vitest unit and integration tests).",
  product: "The feature works end to end in the running app with a real database (Playwright against a booted server).",
  packages: "The right plan or add-on package unlocks the section and the wrong one keeps it locked.",
  systems: "The section holds up against the systems around it: sign-in, tenant isolation, database, webhooks, crons.",
  walkthrough: "A named persona drives the real rendered app in a browser through the section.",
};

/**
 * pattern: matched against a test file's repository path (forward slashes).
 * stress:  representative endpoints for the load scenario. `as` is the persona whose
 *          session cookie the runner sends: "anon" (no cookie) or "owner" (the seeded
 *          ADMIN account test@restoreassist.app, which owns an organisation with data).
 *          `expect` is the set of statuses that count as a correct answer. A path may use
 *          {inspectionId}; the runner fills it with a job it seeds for the owner first.
 *          rateLimit: { max, windowS } for an endpoint behind a limiter, copied from its
 *          applyRateLimit call; see lib/stress.mjs for how throttling is counted.
 */
export const SECTIONS = [
  {
    id: "portal",
    priority: 12,
    name: "Client portal",
    pattern: /(^|\/)portal(\/|-|\.)|lib\/portal\//i,
    // The token lookup is the portal's brute-force guard: 60 calls per 15 minutes per address
    // (app/api/portal/[token]/route.ts). Measured 29/11/2026: it throttled after 59 calls.
    stress: [
      { path: "/portal/login", as: "anon", expect: [200] },
      { path: "/api/portal/not-a-real-token", as: "anon", expect: [400, 401, 403, 404], rateLimit: { max: 60, windowS: 900 } },
    ],
  },
  {
    id: "addons",
    priority: 11,
    name: "Add-on packages",
    pattern: /addon|add-on/i,
    stress: [{ path: "/api/addons/catalog", as: "owner", expect: [200] }, { path: "/api/addons/purchases", as: "owner", expect: [200] }],
  },
  {
    id: "billing",
    priority: 10,
    name: "Billing, plans and subscription",
    pattern: /(^|\/)billing(\/|\.|-)|subscription|checkout|stripe|credits|trial|dashboard\/billing|seat-required|pricing-honesty/i,
    stress: [{ path: "/api/subscription", as: "owner", expect: [200] }, { path: "/api/billing/trial-status", as: "owner", expect: [200] }],
  },
  {
    id: "ios-shell",
    priority: 13,
    name: "iOS and Android app shell",
    pattern: /capacitor|api\/mobile\/|biometric|native-|ios-|android|\/mobile\//i,
    // The shell is a web view of the site with its own user-agent (capacitor.config.ts
    // ios.appendUserAgent). Its first screen is "/", which proxy.ts sends to /login.
    stress: [
      { path: "/", as: "anon", expect: [307], headers: { "user-agent": IOS_SHELL_UA } },
      { path: "/signup", as: "anon", expect: [307], headers: { "user-agent": IOS_SHELL_UA } },
    ],
  },
  {
    id: "sketch",
    priority: 3,
    name: "Sketch and floor plans",
    pattern: /sketch|floorplan|floor-plan/i,
    stress: [{ path: "/api/inspections/{inspectionId}/sketches", as: "owner", expect: [200] }],
  },
  {
    id: "reports",
    priority: 2,
    name: "Reports and restoration documents",
    pattern: /report|restoration-documents|\bnir\b|nir-|pdf/i,
    stress: [{ path: "/api/reports", as: "owner", expect: [200] }, { path: "/api/restoration-documents", as: "owner", expect: [200] }],
  },
  {
    id: "money",
    priority: 5,
    name: "Estimates, scopes, invoices and payments",
    pattern: /invoice|estimate|scope|cost-librar|cost-item|quote|payment|gst|xero-account|pricing-config|rate-engine|money/i,
    stress: [{ path: "/api/invoices", as: "owner", expect: [200] }, { path: "/api/estimates", as: "owner", expect: [200] }],
  },
  {
    id: "clients-claims",
    priority: 4,
    name: "Clients, claims and CRM",
    pattern: /client|claim|crm|contractor|propert/i,
    stress: [{ path: "/api/clients", as: "owner", expect: [200] }, { path: "/api/claims/analyses", as: "owner", expect: [200] }],
  },
  {
    id: "team",
    priority: 9,
    name: "Team, seats and roles",
    pattern: /team|invite|seat|member|role/i,
    stress: [{ path: "/api/team/members", as: "owner", expect: [200] }, { path: "/api/team/invites", as: "owner", expect: [200] }],
  },
  {
    id: "auth",
    priority: 7,
    name: "Sign-in, sign-up and accounts",
    pattern: /auth(?!or)|login|signup|sign-up|password|session|account-deletion|callback-url/i,
    stress: [{ path: "/login", as: "anon", expect: [200] }, { path: "/api/auth/session", as: "anon", expect: [200] }],
  },
  {
    id: "setup",
    priority: 8,
    name: "Setup wizard and onboarding",
    pattern: /setup|onboarding|first-run|first-tradie/i,
    stress: [{ path: "/api/setup/state", as: "owner", expect: [200] }, { path: "/api/onboarding/status", as: "owner", expect: [200] }],
  },
  {
    id: "inspections",
    priority: 1,
    name: "Inspections and field capture",
    pattern: /inspection|moisture|psychro|photo|evidence|field|room|drying|equipment|capture|offline|assessment|completeness|scheduling|job|signoff|signature|tech-/i,
    stress: [
      { path: "/api/inspections", as: "owner", expect: [200] },
      { path: "/api/inspections/{inspectionId}", as: "owner", expect: [200] },
      { path: "/api/inspections/{inspectionId}/photos", as: "owner", expect: [200] },
    ],
  },
  {
    id: "ai",
    priority: 14,
    name: "Margot assistant, AI and voice",
    pattern: /(^|\/)ai(\/|-)|margot|assistant|vision|voice|live-teacher|agents?\/|chatbot|elevenlabs|heygen|interview/i,
    // A business owner's AI surface is the live-teacher co-pilot: 30 session reads a minute per
    // user (app/api/live-teacher/session/route.ts). Margot itself is platform-staff only, so
    // the owner must be refused there (app/api/margot/access/route.ts); measured 29/11/2026.
    stress: [
      { path: "/api/live-teacher/session", as: "owner", expect: [200], rateLimit: { max: 30, windowS: 60 } },
      { path: "/api/margot/access", as: "owner", expect: [403] },
    ],
  },
  {
    id: "integrations",
    priority: 15,
    name: "Integrations (Xero, Ascora, storage, NRPG)",
    pattern: /integration|ascora|xero|storage|google-drive|dr-nrpg|oauth|webhook|synced|cloud-mirror/i,
    stress: [{ path: "/api/integrations", as: "owner", expect: [200] }, { path: "/api/integrations/health", as: "owner", expect: [200] }],
  },
  {
    id: "compliance",
    priority: 16,
    name: "Compliance, WHS and forms",
    pattern: /whs|swms|complian|forms?\/|form-template|authorit|regulatory|standards/i,
    stress: [{ path: "/api/whs", as: "owner", expect: [200] }, { path: "/api/form-templates", as: "owner", expect: [200] }],
  },
  {
    id: "admin-ops",
    priority: 17,
    name: "Admin, operations, analytics and health",
    pattern: /admin|operations|analytics|cron|health|observability|telemetry|governance|internal|releases|harness|pulse|warehouse|workshop|procurement/i,
    // /api/health allows 60 calls a minute per address (app/api/health/route.ts).
    stress: [
      { path: "/api/health", as: "anon", expect: [200, 503], rateLimit: { max: 60, windowS: 60 } },
      { path: "/api/operations/completeness-inbox", as: "owner", expect: [200] },
    ],
  },
  {
    id: "dashboard",
    priority: 6,
    name: "Dashboard home, navigation, search and help",
    pattern: /dashboard|nav|search|notification|help|tour/i,
    stress: [{ path: "/api/dashboard/home-counts", as: "owner", expect: [200] }, { path: "/api/notifications", as: "owner", expect: [200] }],
  },
  {
    id: "public-site",
    priority: 18,
    name: "Public website and pricing",
    pattern: /^app\/(page|about|blog|pricing|features|landing|faq|contact|privacy|terms|solutions|resources|how-it-works|og|sitemap|status)|home-hero|public-|marketing|seo/i,
    stress: [{ path: "/", as: "anon", expect: [200] }, { path: "/pricing", as: "anon", expect: [200] }],
  },
];

/** Section for a repository path, or "tooling" when no product section matches. */
export function sectionOf(repoPath) {
  const p = String(repoPath).replace(/\\/g, "/");
  for (const s of SECTIONS) if (s.pattern.test(p)) return s.id;
  return "tooling";
}

/** Sections in priority order (paying clients' most-used first). */
export function byPriority() {
  return [...SECTIONS].sort((a, b) => a.priority - b.priority);
}
