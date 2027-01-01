/**
 * Customer email sent from the business's own address (founder, 17/12/2026).
 *
 * This is the one owner for "who does a customer email come from". Reports,
 * invoices and portal links call `sendCustomerEmail()`; they never pick a
 * sender themselves.
 *
 * Order of preference:
 *   1. The business's connected Google or Microsoft mailbox (send-only scope).
 *      The email sits in the business's own Sent folder.
 *   2. RestoreAssist's verified platform sender, shown as
 *      "<Business> via RestoreAssist", with replies going to the business.
 *
 * A send that finds the connection revoked or expired marks it NEEDS_RECONNECT
 * (shown on the settings page), and that send falls back to (2). A send whose
 * outcome is unknown (timeout, 5xx) is NOT retried another way, because the
 * mailbox may already have sent it.
 *
 * Every read is keyed by the organisation id the caller passes in. Callers take
 * it from a tenancy-checked record, never from a request body.
 */

import { prisma } from "@/lib/prisma";
import {
  decryptStoredToken,
  encryptTokenForStorage,
} from "@/lib/email/email-connection-tokens";
import {
  parseFromAddress,
  resolveFromAddress,
} from "@/lib/email/resolve-platform-config";
import {
  sendTransactionalEmail,
  type TransactionalAttachment,
} from "@/lib/email/send-transactional";
import {
  MailboxSendError,
  refreshMailboxToken,
  sendViaGmail,
  sendViaMicrosoftGraph,
  type MailboxMessage,
  type MailboxProvider,
} from "@/lib/email/business-mailbox";

export type SenderMode = "PLATFORM" | MailboxProvider;
export type SenderStatus = "NOT_CONNECTED" | "CONNECTED" | "NEEDS_RECONNECT";
export type SendChannel = "business_mailbox" | "platform";

/** What the settings page may show. Never includes a token. */
export interface BusinessSenderView {
  displayName: string | null;
  businessEmail: string | null;
  replyTo: string | null;
  mode: SenderMode;
  status: SenderStatus;
  connectedEmail: string | null;
  lastError: string | null;
  lastErrorAt: Date | null;
}

const VIEW_SELECT = {
  displayName: true,
  businessEmail: true,
  replyTo: true,
  mode: true,
  status: true,
  connectedEmail: true,
  lastError: true,
  lastErrorAt: true,
} as const;

const EMPTY_VIEW: BusinessSenderView = {
  displayName: null,
  businessEmail: null,
  replyTo: null,
  mode: "PLATFORM",
  status: "NOT_CONNECTED",
  connectedEmail: null,
  lastError: null,
  lastErrorAt: null,
};

function requireOrganizationId(organizationId: string): string {
  // A blank id would match nothing on findUnique, but it must never reach an
  // upsert, where it would create a row for "no organisation".
  if (typeof organizationId !== "string" || organizationId.trim() === "") {
    throw new Error("An organisation is required for business email settings.");
  }
  return organizationId;
}

function toView(
  row: Partial<Record<keyof BusinessSenderView, unknown>> | null,
): BusinessSenderView {
  if (!row) return { ...EMPTY_VIEW };
  return {
    displayName: (row.displayName as string | null) ?? null,
    businessEmail: (row.businessEmail as string | null) ?? null,
    replyTo: (row.replyTo as string | null) ?? null,
    mode: ((row.mode as SenderMode | undefined) ?? "PLATFORM") as SenderMode,
    status: ((row.status as SenderStatus | undefined) ??
      "NOT_CONNECTED") as SenderStatus,
    connectedEmail: (row.connectedEmail as string | null) ?? null,
    lastError: (row.lastError as string | null) ?? null,
    lastErrorAt: (row.lastErrorAt as Date | null) ?? null,
  };
}

export async function getBusinessSenderView(
  organizationId: string,
): Promise<BusinessSenderView> {
  const row = await prisma.businessEmailSender.findUnique({
    where: { organizationId: requireOrganizationId(organizationId) },
    select: VIEW_SELECT,
  });
  return toView(row);
}

export interface BusinessSenderDetails {
  displayName: string | null;
  businessEmail: string | null;
  replyTo: string | null;
}

export async function saveBusinessSenderDetails(
  organizationId: string,
  details: BusinessSenderDetails,
): Promise<BusinessSenderView> {
  const id = requireOrganizationId(organizationId);
  const row = await prisma.businessEmailSender.upsert({
    where: { organizationId: id },
    create: { organizationId: id, ...details },
    update: details,
    select: VIEW_SELECT,
  });
  return toView(row);
}

/** Store a fresh mailbox connection. Tokens are encrypted before the write. */
export async function saveMailboxConnection(
  organizationId: string,
  input: {
    provider: MailboxProvider;
    connectedEmail: string | null;
    accessToken: string;
    refreshToken: string | null;
    expiresAt: Date | null;
    connectedByUserId: string;
  },
): Promise<void> {
  const id = requireOrganizationId(organizationId);
  if (!input.refreshToken) {
    // Without a refresh token the connection dies within the hour, and every
    // later send would quietly fall back. Refuse it at connect time instead.
    throw new MailboxSendError(
      "auth",
      "The mailbox did not grant ongoing access. Please try connecting again.",
    );
  }
  const data = {
    mode: input.provider,
    status: "CONNECTED",
    connectedEmail: input.connectedEmail,
    accessToken: encryptTokenForStorage(input.accessToken),
    refreshToken: encryptTokenForStorage(input.refreshToken),
    tokenExpiresAt: input.expiresAt,
    lastError: null,
    lastErrorAt: null,
    connectedByUserId: input.connectedByUserId,
  };
  await prisma.businessEmailSender.upsert({
    where: { organizationId: id },
    create: { organizationId: id, ...data },
    update: data,
  });
}

/** Back to the platform sender. The business details are kept. */
export async function disconnectMailbox(organizationId: string): Promise<void> {
  const id = requireOrganizationId(organizationId);
  await prisma.businessEmailSender.updateMany({
    where: { organizationId: id },
    data: {
      mode: "PLATFORM",
      status: "NOT_CONNECTED",
      connectedEmail: null,
      accessToken: null,
      refreshToken: null,
      tokenExpiresAt: null,
      lastError: null,
      lastErrorAt: null,
    },
  });
}

/** True when this business has a working connected mailbox to send through. */
export async function hasConnectedMailbox(
  organizationId: string | null | undefined,
): Promise<boolean> {
  if (typeof organizationId !== "string" || organizationId.trim() === "") {
    return false;
  }
  let row: { status: string; mode: string } | null = null;
  try {
    row = await prisma.businessEmailSender.findUnique({
      where: { organizationId },
      select: { status: true, mode: true },
    });
  } catch {
    return false;
  }
  return (
    !!row &&
    row.status === "CONNECTED" &&
    (row.mode === "GOOGLE" || row.mode === "MICROSOFT")
  );
}

/**
 * The message a send route shows when a mailbox send's outcome is unknown.
 * The mailbox may already have sent it, so the user is told to check before
 * sending again rather than being invited to retry.
 */
export const MAILBOX_SEND_UNCONFIRMED_MESSAGE =
  "Your mailbox did not confirm the send. Check your Sent folder before sending again, so the customer doesn't get two copies.";

async function markNeedsReconnect(
  organizationId: string,
  reason: string,
): Promise<void> {
  try {
    await prisma.businessEmailSender.updateMany({
      where: { organizationId },
      data: {
        status: "NEEDS_RECONNECT",
        lastError: reason,
        lastErrorAt: new Date(),
      },
    });
  } catch (err) {
    // The send has already fallen back, and failing to record why must not
    // fail the customer email. No token or address is logged.
    console.error(
      "[business-sender] could not record NEEDS_RECONNECT:",
      err instanceof Error ? err.name : "unknown",
    );
  }
}

const REFRESH_MARGIN_MS = 60_000;

async function currentAccessToken(
  organizationId: string,
  provider: MailboxProvider,
  row: {
    accessToken: string;
    refreshToken: string;
    tokenExpiresAt: Date | null;
  },
): Promise<string> {
  const stillValid =
    row.tokenExpiresAt &&
    row.tokenExpiresAt.getTime() - Date.now() > REFRESH_MARGIN_MS;
  if (stillValid) return decryptStoredToken(row.accessToken);

  const refreshed = await refreshMailboxToken(
    provider,
    decryptStoredToken(row.refreshToken),
  );
  await prisma.businessEmailSender.updateMany({
    where: { organizationId },
    data: {
      accessToken: encryptTokenForStorage(refreshed.accessToken),
      ...(refreshed.refreshToken
        ? { refreshToken: encryptTokenForStorage(refreshed.refreshToken) }
        : {}),
      tokenExpiresAt: refreshed.expiresAt,
    },
  });
  return refreshed.accessToken;
}

function cleanDisplayName(value: string | null | undefined): string | null {
  const cleaned = (value ?? "").replace(/[\r\n"<>\\]/g, "").trim();
  return cleaned.length > 0 ? cleaned.slice(0, 120) : null;
}

function isCredentialUnavailable(err: unknown): boolean {
  return (
    !!err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "EMAIL_CONNECTION_CREDENTIAL_UNAVAILABLE"
  );
}

export interface CustomerEmailInput {
  /** From a tenancy-checked record. Null means no business settings, so the platform sender. */
  organizationId: string | null | undefined;
  to: string;
  subject: string;
  html: string;
  text?: string;
  attachments?: TransactionalAttachment[];
  /** Used when the business hasn't entered a display name. */
  fallbackDisplayName?: string | null;
  /** Used when the business hasn't entered a reply-to or business email. */
  fallbackReplyTo?: string | null;
}

export interface CustomerEmailResult {
  data: { id: string } | null;
  error: { name?: string; message?: string } | null;
  channel: SendChannel;
  /** The address the customer sees in the From line. */
  fromAddress: string | null;
  /** Set when a connected mailbox was skipped for this send. */
  fallbackReason?: string;
}

function readSenderRow(organizationId: string) {
  return prisma.businessEmailSender.findUnique({
    where: { organizationId },
    select: {
      ...VIEW_SELECT,
      accessToken: true,
      refreshToken: true,
      tokenExpiresAt: true,
    },
  });
}

export async function sendCustomerEmail(
  input: CustomerEmailInput,
): Promise<CustomerEmailResult> {
  const orgId =
    typeof input.organizationId === "string" &&
    input.organizationId.trim() !== ""
      ? input.organizationId
      : null;

  // A settings read that fails must not stop the customer email: it goes out
  // through the platform sender, with replies to the caller's fallback.
  let row: Awaited<ReturnType<typeof readSenderRow>> = null;
  if (orgId) {
    try {
      row = await readSenderRow(orgId);
    } catch (err) {
      console.error(
        "[business-sender] could not read business email settings:",
        err instanceof Error ? err.name : "unknown",
      );
    }
  }

  const displayName =
    cleanDisplayName(row?.displayName) ??
    cleanDisplayName(input.fallbackDisplayName);
  const replyTo =
    row?.replyTo?.trim() ||
    row?.businessEmail?.trim() ||
    input.fallbackReplyTo?.trim() ||
    undefined;

  let fallbackReason: string | undefined;

  const provider = row?.mode;
  if (
    orgId &&
    row &&
    (provider === "GOOGLE" || provider === "MICROSOFT") &&
    row.status === "CONNECTED" &&
    row.accessToken &&
    row.refreshToken
  ) {
    const fromEmail = row.connectedEmail ?? row.businessEmail;
    if (fromEmail) {
      const message: MailboxMessage = {
        from: {
          email: fromEmail,
          ...(displayName ? { name: displayName } : {}),
        },
        to: [input.to],
        ...(replyTo && replyTo !== fromEmail ? { replyTo } : {}),
        subject: input.subject,
        html: input.html,
        text: input.text,
        attachments: input.attachments,
      };
      try {
        const accessToken = await currentAccessToken(orgId, provider, {
          accessToken: row.accessToken,
          refreshToken: row.refreshToken,
          tokenExpiresAt: row.tokenExpiresAt,
        });
        const id =
          provider === "GOOGLE"
            ? await sendViaGmail(accessToken, message)
            : await sendViaMicrosoftGraph(accessToken, message);
        return {
          data: { id },
          error: null,
          channel: "business_mailbox",
          fromAddress: fromEmail,
        };
      } catch (err) {
        const kind =
          err instanceof MailboxSendError
            ? err.kind
            : isCredentialUnavailable(err)
              ? "auth"
              : "ambiguous";
        const reason =
          err instanceof MailboxSendError
            ? err.message
            : kind === "auth"
              ? "The stored mailbox sign-in could not be read. Please reconnect."
              : "The mailbox connection could not be used.";
        if (kind === "ambiguous") {
          // The mailbox may have sent it, so don't send a second copy.
          return {
            data: null,
            error: { name: "mailbox_send_unconfirmed", message: reason },
            channel: "business_mailbox",
            fromAddress: fromEmail,
          };
        }
        if (kind === "auth") await markNeedsReconnect(orgId, reason);
        fallbackReason = reason;
      }
    }
  }

  // The platform sender: a verified address, the business's name, and replies
  // going to the business. Without SENDER_EMAIL there is no verified address to
  // put the name on, so `from` is left to sendTransactionalEmail, which refuses
  // with its own not_configured error exactly as before.
  let platformEmail: string | null = null;
  try {
    platformEmail = parseFromAddress(resolveFromAddress()).email;
  } catch {
    platformEmail = null;
  }
  const from = platformEmail
    ? displayName
      ? `${displayName} via RestoreAssist <${platformEmail}>`
      : `RestoreAssist <${platformEmail}>`
    : undefined;
  const sent = await sendTransactionalEmail({
    ...(from ? { from } : {}),
    to: input.to,
    subject: input.subject,
    html: input.html,
    ...(input.text ? { text: input.text } : {}),
    ...(input.attachments ? { attachments: input.attachments } : {}),
    ...(replyTo ? { replyTo } : {}),
    organizationId: orgId,
  });
  return {
    data: sent.data,
    error: sent.error,
    channel: "platform",
    fromAddress: platformEmail,
    ...(fallbackReason ? { fallbackReason } : {}),
  };
}
