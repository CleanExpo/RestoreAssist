/**
 * Who may change a business's email sender: the organisation's owner only
 * (the same rule the storage and accounting connections use). The organisation
 * is always resolved from the signed-in user, never from the request.
 */
import { prisma } from "@/lib/prisma";
import type { MailboxProvider } from "@/lib/email/business-mailbox";

export async function ownedOrganizationId(
  userId: string | null | undefined,
): Promise<string | null> {
  if (typeof userId !== "string" || userId.trim() === "") return null;
  const org = await prisma.organization.findFirst({
    where: { ownerId: userId },
    select: { id: true },
  });
  return org?.id ?? null;
}

export function parseMailboxProvider(value: string | undefined): MailboxProvider | null {
  if (value === "google") return "GOOGLE";
  if (value === "microsoft") return "MICROSOFT";
  return null;
}

/** OAuthStateNonce.provider values for this flow. */
export function nonceProvider(provider: MailboxProvider): string {
  return provider === "GOOGLE" ? "BUSINESS_EMAIL_GOOGLE" : "BUSINESS_EMAIL_MICROSOFT";
}

/** Where the owner returns to. Only these two paths, never a request value. */
export type BusinessEmailReturn = "setup" | "settings";

export function returnPath(
  where: BusinessEmailReturn,
  outcome: "connected" | string,
): string {
  const base = where === "setup" ? "/setup" : "/dashboard/settings/email";
  const key = outcome === "connected" ? "businessEmail=connected" : `businessEmailError=${encodeURIComponent(outcome)}`;
  return `${base}?${key}`;
}
