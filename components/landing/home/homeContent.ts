import { BRAND } from "@/lib/brand";
import { PRICING_CONFIG } from "@/lib/pricing";
import { CUSTOMER_WATER_STANDARD } from "@/lib/nir-standards-mapping";
import { RECURRING_ADDONS } from "@/lib/billing/addon-registry";

const trialDays = PRICING_CONFIG.free.trialDays;
const trialReports = PRICING_CONFIG.free.trialReportCredits;

/**
 * Prices quoted in the stance strip, derived rather than typed.
 *
 * Round-5 blocker 4 asked for a drift guard because this file had no reason to
 * stay in step with the billing SSOT, and it had already fallen out: the copy
 * claimed every add-on was $11 while FLOORPLAN_UNDERLAY_ADDON charged $9.95.
 * That outlier was levelled to $11 (founder decision 06/10/2026), so the claim
 * is true again -- but it is now derived, so it cannot quietly stop being true
 * a second time. Same formatting idiom as TierComparison so the two surfaces
 * render the figure identically.
 */
const money = (amount: number) =>
  amount % 1 === 0 ? `$${amount}` : `$${amount.toFixed(2)}`;
const monthlyPlan = PRICING_CONFIG.pricing.monthly;
const planPrice = money(monthlyPlan.amount);
const planReports = monthlyPlan.reportLimit;
const perReportPrice = money(monthlyPlan.amount / planReports);
/**
 * The add-on claim, phrased from the registry rather than asserted.
 *
 * While every recurring add-on is the same price, "are $11 a month each" is
 * the honest sentence. Add one cheaper or dearer and the same expression says
 * "from $X a month each" instead, because "each" would then be a lie. Do not
 * hardcode either wording: the last time this read "are $11/month each" it had
 * to be corrected on a live site.
 */
const addonAmounts = Object.values(RECURRING_ADDONS).map((a) => a.amount);
const cheapestAddonPrice = money(Math.min(...addonAmounts));
const addonsAreUniform =
  Math.min(...addonAmounts) === Math.max(...addonAmounts);
const addonClaim = addonsAreUniform
  ? `are ${cheapestAddonPrice} a month each`
  : `from ${cheapestAddonPrice} a month each`;

/** Shared marketing home copy — same words on Home 1 / 2 / 3; only layout changes. */
export const HOME = {
  trust: [
    CUSTOMER_WATER_STANDARD,
    "NCC 2022",
    "WHS built-in",
    "Australian-designed",
    "Australia + New Zealand",
  ] as const,

  hero: {
    eyebrow: "Restoration management software",
    headline: "Less paperwork. More time to run your restoration business.",
    lead: "Capture site evidence, prepare IICRC-aligned reports, and manage scopes and invoices in one connected workspace.",
    trialReassurance: `${trialDays} days free · No credit card required · ${trialReports} report credits`,
    brand: BRAND.name,
    valueLine:
      "RestoreAssist is restoration management software for contractors in Australia and New Zealand — field capture, IICRC-aligned reports, scopes, and invoices in one workspace.",
    primaryCta: "Start your free trial",
    secondaryCta: "See how it works",
  },

  /** Honest trust signal — no fabricated logos or vanity metrics. */
  proof: {
    eyebrow: "The trial",
    title: "Try it before you pay anything",
    body: "Start a trial with no credit card, clear report-credit limits, Basic reports without an API key, and email support during Australian business hours.",
    bullets: [
      `${trialDays}-day trial · ${trialReports} inspection report credits`,
      "No credit card required to sign up",
      "IICRC-aligned reporting from field capture you control",
    ] as const,
  },

  /**
   * Product overview — founder walkthrough hosted on YouTube.
   * Embedded click-to-load via youtube-nocookie so the page does not
   * fetch player JS until the visitor asks to watch.
   */
  overview: {
    eyebrow: "Product overview",
    title: "Watch how RestoreAssist runs a job",
    body: "A short overview of the claim spine — capture on site, finish the report, and get the client to approve, on one system.",
    youtubeId: "LTvdsd9jSBY",
    playLabel: "Play RestoreAssist overview",
  },

  /**
   * Sub-hero stance strip — the three commitments the product is built on.
   * Every line here is checked against shipped behaviour before it goes out:
   * capture (lib/capture), evidence honesty (lib/evidence/qa-scorer.ts flags
   * "GPS location not recorded" rather than inventing one), and pricing
   * (lib/pricing.ts and lib/billing/addon-registry.ts, read through the
   * derived constants above — never typed here. TECHNICIAN_SEATS is
   * perSeat: true, so it bills its amount x seat count even while every
   * add-on's headline amount is the same).
   * NEVER claim "flat", "no per-seat", or "whole team" pricing here.
   */
  stance: {
    eyebrow: "What we build for",
    pillars: [
      {
        title: "Built for the job, not the claim file",
        body: "Capture the site on your phone — photos, moisture readings, scope notes — while you're standing in it. The report builds from what you recorded, not from what you remembered later.",
      },
      {
        title: "Evidence you can stand behind",
        body: "Every photo carries its real capture data. If a location wasn't recorded, we say so — we don't invent one to fill a field. Your documentation holds up because it's honest.",
      },
      {
        title: "Priced for Australian businesses",
        body: `${planPrice} a month, ${planReports} inspection reports — ${perReportPrice} a report, in Australian dollars. Basic reports on the free trial work without pasting an API key. Provider charges apply only if you add your own key — they bill you directly and we take no margin. Add-ons ${addonClaim}, field technician seats per seat, all itemised on the pricing page.`,
      },
    ] as const,
  },

  workflow: {
    eyebrow: "Remove double-handling",
    title: "Field, office, and client — connected end to end",
    body: "Inspection to scope to report to invoice. One restoration CRM so nothing gets lost between the driveway and the desk — and your team stops rebuilding the same paperwork on every claim.",
    steps: [
      {
        step: "01",
        title: "Capture on site",
        body: "Photos, moisture readings, voice notes, and floor plans — structured for the driveway, not the desktop. Evidence stays tied to the job from the first visit.",
      },
      {
        step: "02",
        title: "Finish the report",
        body: `${CUSTOMER_WATER_STANDARD}-aligned report drafts are built from what you captured. You review, edit, and own every decision before it leaves your company.`,
      },
      {
        step: "03",
        title: "Client approves",
        body: "Share professional PDFs, GST-ready invoices, and approvals through the client portal — so homeowners and insurers get clarity without retyping.",
      },
    ] as const,
  },

  beforeAfter: {
    eyebrow: "The double-handling problem",
    title: "Same job. Two systems. Too many gaps.",
    body: "Most restoration teams still move work from the driveway to the desk by hand. RestoreAssist keeps one record from capture to client approval — so nothing gets rewritten along the way.",
    beforeTitle: "Scattered tools. Repeated work.",
    afterTitle: "One record. One handoff.",
    before: [
      "Field notes on paper or phone",
      "Office retypes the same details",
      "Reports rebuilt from scratch",
      "Invoices and approvals chase by email",
    ] as const,
    after: [
      "Capture once on site",
      "Evidence stays on the job",
      "IICRC-aligned reports from the same record",
      "Client approvals in one portal",
    ] as const,
  },

  platform: {
    eyebrow: "Restoration CRM platform",
    title: "Everything the job needs — without the gaps",
    body: "Built for Australian restoration companies that need compliance depth and field speed in the same product. From moisture logs to insurer-ready paperwork, RestoreAssist keeps office and field on one system.",
    byok: "Basic reports work without an API key. Add your own Anthropic or OpenAI key later if you want usage billed to your account.",
    continuumLabel: "Where capability sits",
    continuumLeft: "Field",
    continuumRight: "Office",
    continuumNote:
      "Each capability stitches onto the same claim spine — nothing orphans between the driveway and the desk.",
    features: [
      {
        lane: "Desk",
        title: "Reports that hold up at audit",
        body: `Produce ${CUSTOMER_WATER_STANDARD}-aligned report drafts that cut hours of writing. Every document stays under your review — professional judgement never leaves the operator.`,
      },
      {
        lane: "Field",
        title: "Capture on site — even offline",
        body: "Evidence, moisture readings, sketches, and voice notes capture on site even without signal — then sync when you are back online.",
      },
      {
        lane: "Office",
        title: "Invoices that reconcile cleanly",
        body: "Variations, discounts, and professional PDF invoices that reconcile cleanly for Australian and New Zealand jobs — without spreadsheet rework.",
      },
      {
        lane: "Client",
        title: "Fewer chase-ups with homeowners",
        body: "Give homeowners a clear path to track progress, approve scopes, and download documents — fewer phone chases, faster sign-off.",
      },
      {
        lane: "Standards",
        title: "Compliance inside the workflow",
        body: "IICRC, WHS, and NCC 2022 references live inside the workflow so standards guide the job instead of living in a separate folder.",
      },
      {
        lane: "Team",
        title: "Office and field on the same job",
        body: "Roles, handoffs, and shared jobs keep field technicians and the office aligned on the same claim — from first visit to final invoice.",
      },
    ] as const,
  },

  damage: {
    eyebrow: "Damage types covered",
    title: "Built for the jobs you actually get called to",
    body: "Water, fire, storm, flood, and mould — one reporting system so your team is not reinventing the process on every claim. Consistent structure. Clearer handoffs. Stronger confidence at sign-off.",
    types: [
      {
        title: "Water damage restoration",
        body: "Category and class workflows with moisture documentation structured for audit, insurer review, and clear homeowner communication.",
      },
      {
        title: "Fire & smoke remediation",
        body: "Structured scoping for soot, odour, and contents — so estimates and reports stay consistent for claims teams and clients.",
      },
      {
        title: "Storm & flood response",
        body: "Rapid field capture when volume spikes. Keep reporting quality high when the phone never stops and crews are stretched thin.",
      },
      {
        title: "Mould remediation",
        body: "Containment and remediation notes tied to recognised standards — documentation that supports decisions, not guesswork.",
      },
    ] as const,
  },

  coverage: {
    eyebrow: "Australia & New Zealand",
    title: "Designed in Australia.",
    titleAside: "Deployed across Australia and New Zealand.",
    body: "State codes, GST, and jurisdictional references are built into the workflow — so restoration software for Queensland works the same way as New South Wales, without rewriting your process for every border you cross.",
    regions: [
      {
        code: "NSW",
        name: "New South Wales",
        note: "SafeWork NSW · Fair Trading · EPA NSW",
      },
      {
        code: "VIC",
        name: "Victoria",
        note: "WorkSafe VIC · building & EPA pathways",
      },
      {
        code: "QLD",
        name: "Queensland",
        note: "WorkSafe QLD · QBCC-ready workflows",
      },
      {
        code: "WA",
        name: "Western Australia",
        note: "WorkSafe WA · state building references",
      },
      {
        code: "SA",
        name: "South Australia",
        note: "SafeWork SA · jurisdictional codes",
      },
      {
        code: "TAS",
        name: "Tasmania",
        note: "WorkSafe TAS · island logistics, same system",
      },
      {
        code: "ACT",
        name: "Australian Capital Territory",
        note: "WorkSafe ACT · Territory building rules",
      },
      {
        code: "NT",
        name: "Northern Territory",
        note: "WorkSafe NT · remote-job ready capture",
      },
      {
        code: "NZ",
        name: "New Zealand",
        note: "GST 15% · AS/NZS moisture & standards paths",
        overseas: true,
      },
    ] as const,
    builtIn: [
      { label: "GST", value: "AU 10% · NZ 15%" },
      { label: "Codes", value: "NCC 2022 · IICRC" },
      { label: "WHS", value: "State regulators in-flow" },
    ] as const,
  },

  /**
   * Positioning — the argument the whole page rests on. Deliberately names no
   * competitor: the claim is about who a vendor answers to, not about any
   * named product's conduct.
   */
  positioning: {
    eyebrow: "Who we answer to",
    title: "Who your software works for tells you everything.",
    paragraphs: [
      "The established platforms are owned by, funded by, or sold to insurance interests. Their job is to make the claim cheaper. That's a legitimate business — it just isn't yours.",
      "When the software is designed around the carrier's workflow, you spend your day feeding their system instead of running your job. Your scope gets questioned by a tool you paid for. Your evidence sits in someone else's database.",
    ] as const,
    close:
      "RestoreAssist has one customer: the restorer. We make your documentation faster, your scope defensible, and your client informed. If that makes your claims run smoother, good. But you're who we answer to.",
  },

  faq: {
    eyebrow: "Frequently asked questions",
    title: "Straight answers for restoration teams",
    body: "Clear detail on trial, pricing, team use, compliance, and field work — so you can decide with confidence.",
  },

  cta: {
    eyebrow: "Start with real work",
    title: "Prove it on your next claim",
    slogan: BRAND.slogan,
    body: `Start with a ${trialDays}-day trial and ${trialReports} inspection report credits. Produce your first IICRC-aligned restoration report without rewriting the same job twice — then see how office and field stay aligned from capture to client approval.`,
    primaryCta: `Start free — ${trialDays}-day trial`,
    secondaryCta: "View pricing",
    reassurances: [
      `${trialDays}-day trial · ${trialReports} report credits`,
      "Basic reports without an API key",
      "Email support during business hours",
    ] as const,
  },
} as const;

export function getHomeFaqs() {
  const trialDays = PRICING_CONFIG.free.trialDays;
  const trialReports = PRICING_CONFIG.free.trialReportCredits;
  return [
    {
      cat: "Product",
      q: "What is RestoreAssist?",
      a: "RestoreAssist is the Australian-designed CRM for restoration contractors — an Office and Field Management System for the Australian Restoration Industry. It connects field capture, IICRC-aligned reporting, GST invoicing, and client approvals in one system so teams remove double-handling between the driveway and the desk.",
    },
    {
      cat: "Trial",
      q: "What's included in the free trial?",
      a: `${trialDays}-day trial with ${trialReports} inspection report credits. Basic reports work without pasting an API key. Provider charges apply only if you add your own Anthropic or OpenAI key later. Field capture, reporting, invoicing, and the client portal are ready from day one — so you can prove value on real work without rewriting your process.`,
    },
    {
      cat: "Pricing",
      q: "How does pricing work?",
      a: `Start free for ${trialDays} days with ${trialReports} report credits, then ${planPrice} a month. Field technician seats and optional add-ons are billed on top, and every charge is itemised on the pricing page.`,
    },
    {
      cat: "Team",
      q: "How do I add my team?",
      a: `During the free trial you can add field technicians without buying seats. On the paid plan, each field technician needs a seat, ${money(RECURRING_ADDONS.TECHNICIAN_SEATS.amount)} a month per seat. The plan comes with no technician seats, so you buy one for each technician you add. Roles and shared jobs keep owners, office managers, and field technicians on the same claim — from first visit to final invoice.`,
    },
    {
      cat: "Reports",
      q: "Does RestoreAssist create IICRC S500 reports?",
      a: `Yes. RestoreAssist helps produce ${CUSTOMER_WATER_STANDARD}-aligned report drafts from what you captured. You review, edit, and own the final document — professional judgement stays with the operator on every claim.`,
    },
    {
      cat: "Setup",
      q: "Do I need my own AI key?",
      a: "Not for Basic reports on the free trial — you can start without pasting a key. Add your own Anthropic or OpenAI key when you want usage billed to your account, or when you move to paid generation. That provider bills you directly and we take no share. You still review and own every report before it leaves your company.",
    },
    {
      cat: "Compliance",
      q: "Is it compliant with Australian building codes and WHS?",
      a: "RestoreAssist includes inbuilt IICRC frameworks, WHS policies, and Australian Building Code / NCC 2022 references so compliance is part of the daily workflow — not a separate checklist after the job.",
    },
    {
      cat: "Field",
      q: "Can field technicians use it offline on site?",
      a: "Yes. Field capture is designed for real job sites — evidence, moisture readings, and sketches can be captured offline and sync when you are back online, so poor reception does not stall the job.",
    },
    {
      cat: "Office",
      q: "Does this replace our accounting tools?",
      a: "RestoreAssist is built for restoration operations — field capture, reporting, invoicing workflows, and client approvals. It sits alongside the tools your office already uses for bookkeeping rather than forcing a full finance rip-and-replace.",
    },
  ] as const;
}
