import { escapeHtml } from "@/lib/email";

export function clientPortalInviteSubject(contractorName: string): string {
  const trimmed = contractorName.trim() || "Your restoration team";
  return `${trimmed} — your secure job page`;
}

export function buildClientPortalInviteEmailHtml(input: {
  url: string;
  contractorName: string;
  businessPhone?: string | null;
  expiresAt?: Date;
  clientName?: string | null;
  inspectionNumber?: string | null;
  propertyAddress?: string | null;
}): string {
  const safeUrl = escapeHtml(input.url);
  const safeContractor = escapeHtml(
    input.contractorName.trim() || "Your restoration team",
  );
  const clientName = input.clientName?.trim();
  const greeting = clientName
    ? `<p>Hi ${escapeHtml(clientName)},</p>`
    : "<p>Hello,</p>";
  const jobLine =
    input.propertyAddress?.trim()
      ? `<p><strong>${escapeHtml(input.inspectionNumber ?? "Your job")}</strong> — ${escapeHtml(input.propertyAddress)}</p>`
      : "";

  const phone = input.businessPhone?.trim();
  const expiry = input.expiresAt?.toLocaleDateString("en-AU", {
    timeZone: "Australia/Sydney",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });

  return `${greeting}
<p><strong>${safeContractor}</strong> has set up a secure page where you can follow your job.</p>
${jobLine}
<p>You can add photos for our team and complete any approvals. You do not need to create an account.</p>
<p><a href="${safeUrl}">Open your job page</a></p>
${expiry ? `<p>This link works until ${expiry}.</p>` : ""}
${phone ? `<p>Questions? Call ${safeContractor} on ${escapeHtml(phone)}.</p>` : ""}
<p style="word-break:break-all;color:#64748b;font-size:12px">${safeUrl}</p>
<p>If you didn’t expect this email, you can ignore it.</p>
<p style="color:#94a3b8;font-size:11px">Sent via RestoreAssist on behalf of ${safeContractor}.</p>`;
}
