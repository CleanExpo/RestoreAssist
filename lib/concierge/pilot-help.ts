/**
 * Approved contractor/pilot concierge corpus (RA-8203).
 * Curated from public help themes — not live MDX load (stable for tests and prompts).
 */

export type PilotHelpTopic =
  | "inspection"
  | "capture"
  | "portal"
  | "integrations"
  | "privacy"
  | "support";

export type PilotHelpArticle = {
  slug: string;
  title: string;
  summary: string;
  topics: PilotHelpTopic[];
  sections: { heading: string; body: string }[];
};

export const PILOT_CONCIERGE_INTRO =
  "In-product guidance for RestoreAssist contractors (e.g. Kalach / DRC pilot). Read-only — you complete actions in the dashboard.";

export const PILOT_HELP_ARTICLES: PilotHelpArticle[] = [
  {
    slug: "first-inspection",
    title: "Start and submit a job",
    summary: "From new inspection through capture to handover.",
    topics: ["inspection", "capture"],
    sections: [
      {
        heading: "Create the job",
        body: "Use /dashboard/inspections/new or intake. Pick claim type and property details. Save before field capture.",
      },
      {
        heading: "Field evidence",
        body: "Open the inspection → Field hub for photos, moisture readings, affected areas, and scope items. Photos optional for Basic AI draft; readings strengthen reports.",
      },
      {
        heading: "Submit to office",
        body: "When capture is complete, use the inspection submit flow so the office sees processingComplete. Technicians cannot email final reports — managers use send gates.",
      },
    ],
  },
  {
    slug: "photos-moisture",
    title: "Photos and moisture readings",
    summary: "Chain-of-custody photos and moisture location.",
    topics: ["capture", "inspection"],
    sections: [
      {
        heading: "Photos",
        body: "Use the camera on the inspection / field page. Tag by room. Hashed metadata (time, GPS when allowed) supports IICRC chain-of-custody. Re-tag from the photo grid if needed.",
      },
      {
        heading: "Moisture",
        body: "Add readings from the monitoring / moisture panel on the job. Pick the correct location and material. Voided readings never appear on the client portal.",
      },
      {
        heading: "N/A and dense screens",
        body: "If a section does not apply, use explicit N/A or skip where the form allows — do not leave required checklist rows blank. Help text on each panel names what insurers expect.",
      },
    ],
  },
  {
    slug: "share-client-portal",
    title: "Client portal and job links",
    summary: "Share progress without Zoom.",
    topics: ["portal", "inspection"],
    sections: [
      {
        heading: "Job link",
        body: "Issue a client portal link from the inspection (client portal link action). The homeowner opens /portal/<token> without a contractor login.",
      },
      {
        heading: "Portal account",
        body: "Invite the client for multi-report access at /portal/login. Expired links are recovered via /portal/recovery — homeowners never use /dashboard.",
      },
      {
        heading: "Client concierge",
        body: "When enabled, clients see a Help concierge on portal pages for access, reports, and approvals — separate from this contractor concierge.",
      },
    ],
  },
  {
    slug: "zoho-crm-pilot",
    title: "Zoho CRM (pilot)",
    summary: "Connect and honest sync scope for pilot orgs.",
    topics: ["integrations"],
    sections: [
      {
        heading: "Enablement",
        body: "Zoho appears on /dashboard/integrations only when the platform flag is on for your environment. Connect via OAuth; finish in the integrations callback.",
      },
      {
        heading: "What sync does today",
        body: "Pilot path pushes inspection/customer records outbound per RA-8199 queue — not full two-way CRM replacement. Check Integrations → health and sync history for SUCCESS rows.",
      },
      {
        heading: "When it fails",
        body: "Reconnect OAuth, confirm AU/US/EU region matches your Zoho account, then retry sync. Escalate to your RestoreAssist pilot contact with org name and timestamp — not Unite Group Zoom.",
      },
    ],
  },
  {
    slug: "integrations-health",
    title: "Integrations and Xero",
    summary: "Connectors, health page, and billing add-ons.",
    topics: ["integrations"],
    sections: [
      {
        heading: "Health",
        body: "/dashboard/integrations/health shows token validity, OAuth reachability, and sync success rate per connector.",
      },
      {
        heading: "Xero",
        body: "Golden path: connect → map accounts in settings → push invoice → verify sync log. See help article connect-xero in dashboard help.",
      },
      {
        heading: "Ascora / others",
        body: "Ascora is historical import + labour sync, not live CRM mirroring. ServiceM8 and other connectors follow the same integrations page pattern.",
      },
    ],
  },
  {
    slug: "privacy-and-data",
    title: "Privacy and where data lives",
    summary: "Pilot data residency expectations.",
    topics: ["privacy", "support"],
    sections: [
      {
        heading: "Tenant boundary",
        body: "Your organisation sees only its inspections, clients, and reports. This concierge never reads another customer's data.",
      },
      {
        heading: "CRM residency",
        body: "CRM connector choices (Zoho/Xero) tie to RA-8202 residency decisions. Configure connectors only on your workspace; Unite staff do not browse your CRM.",
      },
      {
        heading: "Questions",
        body: "For contractual privacy or retention, contact your restoration business lead or RestoreAssist support — not generic AI speculation.",
      },
    ],
  },
  {
    slug: "pilot-support",
    title: "When concierge cannot unblock",
    summary: "Honest escalation.",
    topics: ["support"],
    sections: [
      {
        heading: "Try first",
        body: "Dashboard help (/dashboard/help), this concierge, and integrations health for connector errors.",
      },
      {
        heading: "Escalate",
        body: "Use /dashboard/support for a ticket. For Kalach/DRC pilot blockers, name the inspection number, screen, and error text. No Zoom scheduling with Phill.",
      },
    ],
  },
];

export function getPilotHelpArticle(slug: string): PilotHelpArticle | undefined {
  return PILOT_HELP_ARTICLES.find((a) => a.slug === slug);
}