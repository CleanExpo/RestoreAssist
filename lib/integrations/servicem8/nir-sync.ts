/**
 * ServiceM8 NIR Sync Module
 *
 * Translates a completed NIR into a ServiceM8 job + materials + note.
 * Best paired with Xero or MYOB for accounting.
 */

import { ConnectionChangedError } from "../synced-marks";
import { beginExport } from "../export-session";
import { ServiceM8Client } from "./client";
import type { NIRJobPayload } from "../xero/nir-sync";

const SM8_BASE = "https://api.servicem8.com/api_1.0";

function dollars(cents: number): string {
  return (Math.round(cents) / 100).toFixed(2);
}

export async function syncNIRJobToServiceM8(
  integrationId: string,
  job: NIRJobPayload,
  began?: string | null,
): Promise<{ sm8JobUuid: string; sm8JobNumber?: string; unsent?: string }> {
  const session = await beginExport(
    integrationId,
    "SERVICEM8",
    "ServiceM8",
    () => new ServiceM8Client(integrationId),
    began,
  );

  const headers = {
    Authorization: `Bearer ${session.tokens.accessToken}`,
    Accept: "application/json",
    "Content-Type": "application/json",
  };

  const jobRes = await fetch(`${SM8_BASE}/job.json`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      status: "Completed",
      job_address: job.propertyAddress,
      company_name: job.clientName,
      ...(job.clientPhone && { contact_phone: job.clientPhone }),
      ...(job.clientEmail && { contact_email: job.clientEmail }),
      job_description: [
        `NIR: ${job.reportNumber}`,
        `Damage: ${job.damageType}`,
        job.waterCategory ? `Cat.${job.waterCategory}` : "",
        job.waterClass ? `Class ${job.waterClass}` : "",
        job.insuranceClaim ? `Claim: ${job.insuranceClaim}` : "",
        job.technician || "",
      ]
        .filter(Boolean)
        .join(" | "),
      completion_date: job.inspectionDate.toISOString().split("T")[0],
    }),
  });

  if (!jobRes.ok) {
    await session.failed(`ServiceM8 job create failed: ${jobRes.statusText}`);
    throw new Error(`ServiceM8 error: ${jobRes.statusText}`);
  }

  const jobData = await jobRes.json();
  const jobUuid = jobData?.uuid || jobRes.headers.get("x-record-uuid");
  if (!jobUuid) throw new Error("ServiceM8: no job UUID returned");

  // The job is there by now, so what goes with it is sent piece by piece and
  // what ServiceM8 did not take is said, never passed off as sent.
  const add = async (what: string, path: string, body: object): Promise<string | null> => {
    try {
      await session.stillConnected();
      const answer = await fetch(`${SM8_BASE}/${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ job_uuid: jobUuid, ...body }),
      });
      return answer.ok ? null : what;
    } catch (error) {
      if (error instanceof ConnectionChangedError) throw error;
      return what;
    }
  };
  const missing: Array<string | null> = [];
  for (const item of job.scopeItems) {
    missing.push(
      await add(item.description, "jobmaterial.json", {
        name: item.iicrcRef ? `${item.description} [${item.iicrcRef}]` : item.description,
        unit_price: dollars(item.unitPriceExGST),
        qty: item.quantity,
        active: 1,
        notes: item.category,
      }),
    );
  }

  // RA-7736: the contingency is not a scope item (RA-7708); post it as one
  // more material, shaped exactly like the priced lines above.
  if (job.contingencyExGST && job.contingencyExGST > 0) {
    missing.push(
      await add("Contingency", "jobmaterial.json", {
        name: "Contingency",
        unit_price: dollars(job.contingencyExGST),
        qty: 1,
        active: 1,
        notes: "Commercial adjustment",
      }),
    );
  }

  // Post NIR summary note
  missing.push(
    await add("the summary note", "jobnote.json", {
      note: [
        `=== NIR Restoration Report ===`,
        `Report ID: ${job.reportId}`,
        `Property: ${job.propertyAddress}`,
        `Damage: ${job.damageType}${job.waterCategory ? " Cat." + job.waterCategory : ""}${job.waterClass ? " Class " + job.waterClass : ""}`,
        job.insuranceClaim ? `Insurance Claim: ${job.insuranceClaim}` : "",
        `Total (ex GST): $${dollars(job.totalExGST)}`,
        `Total (inc GST): $${dollars(job.totalIncGST)}`,
      ]
        .filter(Boolean)
        .join("\n"),
    }),
  );

  const left = missing.filter((what): what is string => what !== null);
  const unsent =
    left.length > 0
      ? `ServiceM8 has the job but did not take: ${left.join(", ")}. Add them there`
      : undefined;
  await session.sent(unsent);
  return {
    sm8JobUuid: jobUuid,
    sm8JobNumber: jobData?.generated_job_id,
    ...(unsent ? { unsent } : {}),
  };
}
