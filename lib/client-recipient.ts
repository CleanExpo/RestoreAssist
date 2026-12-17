import { extractEmailFromText } from "@/lib/contact-email";
import { decodeSanitizedEntities } from "@/lib/sanitize";
import { lowerPlainEmail } from "@/lib/validation/email";

/**
 * The one rule for which client a job's email goes to (RA-7997).
 *
 * A job can carry a client through its report, directly, or both. Every send
 * path and every readiness check reads this, so a readiness screen can never
 * say "ready" for a job the send would refuse. The report's client comes first
 * because it is the record the report itself is addressed to. A linked report
 * client with a blank address means no recipient, never the job's client: the
 * two links are independent, so that could send one client's report to another.
 * For the same reason, a report with no client of its own but written for
 * another email (or one that can't be read) also means no recipient.
 */
export interface ClientRecipientSources<C extends { email?: string | null }> {
  reportClient?: C | null;
  inspectionClient?: C | null;
  /** The contact text typed on the report. Always pass it when there is one. */
  reportContactDetails: string | null | undefined;
}

export interface ResolvedClientRecipient<C> {
  client: C;
  email: string;
}

export function resolveClientRecipient<C extends { email?: string | null }>(
  sources: ClientRecipientSources<C>,
): ResolvedClientRecipient<C> | null {
  const client = sources.reportClient ?? sources.inspectionClient;
  const email = client?.email?.trim();
  if (!client || !email) return null;
  if (!sources.reportClient && sources.reportContactDetails?.includes("@")) {
    // Read "o&#x27;brien@" as o'brien@, never as brien@. Text still encoded
    // after that names nobody we can be sure of.
    const details = decodeSanitizedEntities(sources.reportContactDetails);
    const writtenFor = decodeSanitizedEntities(details) === details ? extractEmailFromText(details) : null;
    if (!writtenFor || lowerPlainEmail(writtenFor) !== lowerPlainEmail(email)) return null;
  }
  return { client, email };
}
