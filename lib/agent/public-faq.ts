import { TECHNICIAN_SEATS_ADDON } from "@/lib/billing/technician-seats-addon";
import { PRICING_CONFIG } from "@/lib/pricing";

const trialDays = PRICING_CONFIG.free.trialDays;
const trialReports = PRICING_CONFIG.free.trialReportCredits;

/**
 * The public FAQ. The homepage, /faq, the FAQPage schema, the markdown
 * pages and the public MCP tool all read this list, so an answer cannot
 * say one thing in the page and another in the markup.
 */
export const PUBLIC_FAQS = [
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
    a: `Start free for ${trialDays} days with ${trialReports} report credits, then $${PRICING_CONFIG.pricing.monthly.amount} a month. Field technician seats and optional add-ons are billed on top, and every charge is itemised on the pricing page.`,
  },
  {
    cat: "Team",
    q: "How do I add my team?",
    a: `During the free trial you can add field technicians without buying seats. On the paid plan, each field technician needs a seat, $${TECHNICIAN_SEATS_ADDON.amount} a month per seat. The plan comes with no technician seats, so you buy one for each technician you add. Roles and shared jobs keep owners, office managers, and field technicians on the same claim — from first visit to final invoice.`,
  },
  {
    cat: "Reports",
    q: "Does RestoreAssist create IICRC S500 reports?",
    a: "Yes. RestoreAssist helps produce AS-IICRC S500:2025-aligned report drafts from what you captured. You review, edit, and own the final document — professional judgement stays with the operator on every claim.",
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

export type PublicFaq = (typeof PUBLIC_FAQS)[number];
