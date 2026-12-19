/**
 * White-label platform brand: the ONE owner of "what is this product called,
 * what does its logo look like, and who does mail come from".
 *
 * Two layers of branding exist and must not be confused:
 *
 *   1. The CONTRACTOR's own brand (Organization.name / logoUrl / primaryColor,
 *      resolved by `resolveOrgBrandTheme` in lib/clients/brand.ts). That is the
 *      restoration firm the homeowner hired, and it already shows on the portal
 *      and on reports.
 *   2. The PLATFORM brand: the product the contractor is using. On the shared
 *      system that is "RestoreAssist". For a white-label partner (first one:
 *      Mario Conde's RackVant, product name "Lucas") it is the partner's
 *      product name, logo, colour, support address and mail sender name.
 *
 * This module owns layer 2. Resolution order, field by field:
 *
 *   partner brand record linked to the organisation (shared system)
 *     → deployment env (self-hosted white-label server, PR #2900)
 *     → RestoreAssist defaults.
 *
 * A field left empty at one layer falls through to the next, so a partner can
 * supply only a name and still get a working logo and sender.
 *
 * Tenancy: the record is only ever read through the caller's OWN organisation
 * id (`getPlatformBrandForOrganization` in ./get-platform-brand.ts). There is no lookup by brand id or by
 * name, so one organisation can never be served another's partner brand.
 */
import { z } from "zod";
import { readEnv } from "@/lib/env";

export interface PlatformBrand {
  /** Product name shown in titles, "Powered by …", mail sender names. */
  productName: string;
  /** Absolute HTTPS URL, or a site-relative path for the bundled default. */
  logoUrl: string;
  /** 6-character hex with leading #. */
  primaryColor: string;
  supportEmail: string;
  /** Display name on outbound mail ("Lucas <noreply@…>"). */
  senderName: string;
  /** Name the in-app assistant uses for itself. */
  assistantName: string;
  /** True when anything other than the RestoreAssist defaults is in force. */
  isWhiteLabel: boolean;
}

export const RESTOREASSIST_PLATFORM_BRAND: PlatformBrand = Object.freeze({
  productName: "RestoreAssist",
  logoUrl: "/logo.png",
  primaryColor: "#0b1f3a",
  supportEmail: "support@restoreassist.app",
  senderName: "RestoreAssist",
  assistantName: "Margot",
  isWhiteLabel: false,
});

/** Shape of the stored partner record (all optional: fall through when empty). */
export interface PartnerBrandFields {
  productName?: string | null;
  logoUrl?: string | null;
  primaryColor?: string | null;
  supportEmail?: string | null;
  senderName?: string | null;
  assistantName?: string | null;
}

const HEX = /^#[0-9a-fA-F]{6}$/;
const nameSchema = z.string().trim().min(1).max(60);
const emailSchema = z.string().trim().email().max(254);

/** Shared validation for the admin form and the env reader. */
export const partnerBrandInputSchema = z.object({
  productName: nameSchema,
  logoUrl: z
    .string()
    .url()
    .refine((v) => v.startsWith("https://"), "Logo must be an HTTPS URL")
    .nullable()
    .optional(),
  primaryColor: z
    .string()
    .regex(HEX, "Colour must be 6-character hex, for example #103e2a")
    .nullable()
    .optional(),
  supportEmail: emailSchema.nullable().optional(),
  senderName: nameSchema.nullable().optional(),
  assistantName: nameSchema.nullable().optional(),
});

export type PartnerBrandInput = z.infer<typeof partnerBrandInputSchema>;

function cleanName(v: string | null | undefined): string | null {
  const parsed = nameSchema.safeParse(v ?? "");
  return parsed.success ? parsed.data : null;
}
function cleanEmail(v: string | null | undefined): string | null {
  const parsed = emailSchema.safeParse(v ?? "");
  return parsed.success ? parsed.data : null;
}
function cleanLogo(v: string | null | undefined): string | null {
  const t = v?.trim();
  return t && t.startsWith("https://") ? t : null;
}
function cleanColour(v: string | null | undefined): string | null {
  const t = v?.trim();
  return t && HEX.test(t) ? t : null;
}

const WHITE_LABEL_ENV = [
  "WHITE_LABEL_PRODUCT_NAME",
  "WHITE_LABEL_LOGO_URL",
  "WHITE_LABEL_PRIMARY_COLOR",
  "WHITE_LABEL_SUPPORT_EMAIL",
  "WHITE_LABEL_SENDER_NAME",
  "WHITE_LABEL_ASSISTANT_NAME",
] as const;

/** This server's WHITE_LABEL_* values, read through lib/env (RA-7784). */
function deploymentEnv(): Record<string, string | undefined> {
  return Object.fromEntries(WHITE_LABEL_ENV.map((name) => [name, readEnv(name)]));
}

/** Read the deployment-level brand for a self-hosted white-label server. */
export function partnerBrandFromEnv(
  env: Record<string, string | undefined> = deploymentEnv(),
): PartnerBrandFields | null {
  const fields: PartnerBrandFields = {
    productName: env.WHITE_LABEL_PRODUCT_NAME,
    logoUrl: env.WHITE_LABEL_LOGO_URL,
    primaryColor: env.WHITE_LABEL_PRIMARY_COLOR,
    supportEmail: env.WHITE_LABEL_SUPPORT_EMAIL,
    senderName: env.WHITE_LABEL_SENDER_NAME,
    assistantName: env.WHITE_LABEL_ASSISTANT_NAME,
  };
  return Object.values(fields).some((v) => v && v.trim()) ? fields : null;
}

/**
 * Pure resolver. Each field takes the first valid value from: record, env,
 * RestoreAssist default. Invalid values (http logo, bad hex, bad email) are
 * skipped rather than rendered.
 */
export function resolvePlatformBrand(
  record: PartnerBrandFields | null | undefined,
  envBrand: PartnerBrandFields | null | undefined = partnerBrandFromEnv(),
): PlatformBrand {
  const d = RESTOREASSIST_PLATFORM_BRAND;
  const layers = [record, envBrand].filter(Boolean) as PartnerBrandFields[];
  const pick = <T>(
    get: (l: PartnerBrandFields) => string | null | undefined,
    clean: (v: string | null | undefined) => T | null,
  ): T | null => {
    for (const l of layers) {
      const v = clean(get(l));
      if (v !== null) return v;
    }
    return null;
  };

  const productName = pick((l) => l.productName, cleanName);
  const brand: PlatformBrand = {
    productName: productName ?? d.productName,
    logoUrl: pick((l) => l.logoUrl, cleanLogo) ?? d.logoUrl,
    primaryColor: pick((l) => l.primaryColor, cleanColour) ?? d.primaryColor,
    supportEmail: pick((l) => l.supportEmail, cleanEmail) ?? d.supportEmail,
    // A partner that names its product but not its sender sends as the product.
    senderName: pick((l) => l.senderName, cleanName) ?? productName ?? d.senderName,
    assistantName: pick((l) => l.assistantName, cleanName) ?? d.assistantName,
    isWhiteLabel: false,
  };
  brand.isWhiteLabel =
    brand.productName !== d.productName ||
    brand.logoUrl !== d.logoUrl ||
    brand.senderName !== d.senderName;
  return brand;
}

/** "Lucas <noreply@x>" for a white-label brand; RestoreAssist otherwise. */
export function brandedFromAddress(email: string, brand: PlatformBrand): string {
  const safeName = brand.senderName.replace(/[<>"\r\n]/g, "").trim();
  return `${safeName} <${email.trim()}>`;
}

/**
 * Product name for surfaces with no organisation in hand (PDF headers and
 * footers, page titles): deployment env, else RestoreAssist. A self-hosted
 * white-label server sets WHITE_LABEL_PRODUCT_NAME and every one of these
 * surfaces follows.
 */
export function deploymentProductName(
  env: Record<string, string | undefined> = deploymentEnv(),
): string {
  return resolvePlatformBrand(null, partnerBrandFromEnv(env)).productName;
}

/** The bare address from "Name <email>" or "email"; null when unparseable. */
export function parseEmailFromAddress(from: string): string | null {
  const m = from.match(/<([^>]+)>/);
  const email = (m ? m[1] : from).trim();
  return /^[^\s@<>]+@[^\s@<>]+$/.test(email) ? email : null;
}
