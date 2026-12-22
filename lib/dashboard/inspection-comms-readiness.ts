import { REPORT_DELIVERY_EVIDENCE_ACTIONS } from "@/lib/lifecycle/report-delivery";

export type ClientSendChecklistItem = {
  id: string;
  label: string;
  ok: boolean;
  hint: string;
  href?: string;
};

export type InspectionCommsReadiness = {
  emailServiceConfigured: boolean;
  clientHasEmail: boolean;
  clientEmail: string | null;
  /** The portal opens on the report's client, so a link needs one. */
  portalClientReady: boolean;
  reportId: string | null;
  reportStatus: string | null;
  reportPdfReady: boolean;
  reportDeliveredAt: string | null;
  portalLinkEmailedAt: string | null;
  clientEmailSentAt: string | null;
  /** null when the check could not run: unknown, not zero. */
  completenessBlockerCount: number | null;
  completenessCheckError?: boolean;
  /** Required field-evidence gaps (RA-8184). null when audit could not run. */
  requiredFieldEvidenceGapCount: number | null;
  fieldEvidenceCheckError?: boolean;
  inspectionId?: string | null;
};

/** Checklist for emailing a secure job link (PDF completion not required). */
export function buildClientPortalLinkChecklist(
  input: Pick<
    InspectionCommsReadiness,
    "emailServiceConfigured" | "clientHasEmail" | "clientEmail" | "portalClientReady"
  >,
): ClientSendChecklistItem[] {
  return [
    {
      id: "client-email",
      label: "Client email on file",
      ok: input.clientHasEmail,
      hint: input.clientHasEmail
        ? `Will send to ${input.clientEmail}`
        : "Add the client's email on the client record or insurer tab.",
    },
    {
      id: "report-client",
      label: "Report made for this client",
      ok: input.portalClientReady,
      hint: input.portalClientReady
        ? "The portal will open on this client's report."
        : "The portal shows this client's report. Create it with the client's email; if the job already has a report, RestoreAssist support can link the client to it.",
    },
    {
      id: "mailtrap",
      label: "Email provider (Mailtrap / platform)",
      ok: input.emailServiceConfigured,
      hint: input.emailServiceConfigured
        ? "MAILTRAP_API_KEY + SENDER_EMAIL (or workspace BYOK) is configured."
        : "Set MAILTRAP_API_KEY and SENDER_EMAIL in env, or configure Settings → Email (owners).",
      href: "/dashboard/settings/email",
    },
  ];
}

export function buildClientSendChecklist(
  input: InspectionCommsReadiness,
): ClientSendChecklistItem[] {
  const reportHref = input.reportId
    ? `/dashboard/reports/${input.reportId}`
    : undefined;
  return [
    {
      id: "client-email",
      label: "Client email on file",
      ok: input.clientHasEmail,
      hint: input.clientHasEmail
        ? `Will send to ${input.clientEmail}`
        : "Add the client's email on the client record or insurer tab.",
      href: reportHref,
    },
    {
      id: "mailtrap",
      label: "Email provider (Mailtrap / platform)",
      ok: input.emailServiceConfigured,
      hint: input.emailServiceConfigured
        ? "MAILTRAP_API_KEY + SENDER_EMAIL (or workspace BYOK) is configured."
        : "Set MAILTRAP_API_KEY and SENDER_EMAIL in env, or configure Settings → Email (owners).",
      href: "/dashboard/settings/email",
    },
    {
      id: "pdf",
      label: "Report ready to send",
      ok: input.reportPdfReady,
      hint: input.reportPdfReady
        ? "Report is completed — PDF export is available."
        : "Complete the report before emailing the client.",
      href: reportHref,
    },
    ...(input.requiredFieldEvidenceGapCount !== null
      ? [
          {
            id: "field-evidence",
            label: "Required field evidence captured",
            ok: input.requiredFieldEvidenceGapCount === 0,
            hint:
              input.requiredFieldEvidenceGapCount === 0
                ? "Required on-site capture items are on the job."
                : `${input.requiredFieldEvidenceGapCount} required item${
                    input.requiredFieldEvidenceGapCount === 1 ? "" : "s"
                  } still missing — finish capture before emailing the client.`,
            href: input.inspectionId
              ? `/dashboard/inspections/${input.inspectionId}#field-evidence-checklist`
              : undefined,
          } satisfies ClientSendChecklistItem,
        ]
      : []),
  ];
}

export function isClientEmailJourneyComplete(input: {
  reportDeliveredAt: string | null;
  portalLinkEmailedAt: string | null;
}): boolean {
  return Boolean(input.reportDeliveredAt || input.portalLinkEmailedAt);
}

/** Actions queried for portal link email proof (inspection-scoped). */
export const CLIENT_PORTAL_LINK_EMAILED_ACTION = "CLIENT_PORTAL_LINK_EMAILED";

export const REPORT_DELIVERY_ACTIONS = [
  ...REPORT_DELIVERY_EVIDENCE_ACTIONS,
] as const;
