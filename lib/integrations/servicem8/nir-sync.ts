/**
 * ServiceM8 NIR Sync Module
 *
 * Translates a completed NIR into a ServiceM8 job + materials + note.
 * Best paired with Xero or MYOB for accounting.
 */

import { markIntegrationError, logSync } from "../oauth-handler";
import { confirming, createFailed, noted, UnconfirmedCreateError } from "../nir-delivery";
import type { Connection } from "../nir-connection";
import type { NIRJobPayload } from "../xero/nir-sync";

const SM8_BASE = "https://api.servicem8.com/api_1.0";

const STATUS = { estimate: "Quote", work: "Work Order", finished: "Completed" } as const;

/** The day it was there, not in UTC, which is the day before until 10 or 11 am. */
function localDay(at: Date, country: NIRJobPayload["country"]): string {
  const timeZone = country === "NZ" ? "Pacific/Auckland" : "Australia/Sydney";
  return new Intl.DateTimeFormat("en-CA", { timeZone, dateStyle: "short" }).format(at);
}

function dollars(cents: number): string {
  return (Math.round(cents) / 100).toFixed(2);
}

/**
 * Whether a job sent earlier is in the account connected now. ServiceM8 doesn't
 * say which account that is, so the job itself is asked for. "unknown" when it
 * gave no answer that settles it.
 */
export async function serviceM8Has(jobUuid: string, { accessToken }: Connection): Promise<"yes" | "no" | "unknown"> {
  try {
    const res = await fetch(`${SM8_BASE}/job/${encodeURIComponent(jobUuid)}.json`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    });
    if (res.status === 404) return "no";
    return res.ok ? "yes" : "unknown";
  } catch {
    return "unknown";
  }
}

export async function syncNIRJobToServiceM8(
  integrationId: string,
  job: NIRJobPayload,
  { accessToken }: Connection,
): Promise<{ sm8JobUuid: string; sm8JobNumber?: string; warning?: string }> {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    "Content-Type": "application/json",
  };

  const jobRes = await confirming(() => fetch(`${SM8_BASE}/job.json`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      // "Completed" takes a job off everybody's list, so only finished work is.
      status: STATUS[job.stage],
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
      ...(job.finishedAt && { completion_date: localDay(job.finishedAt, job.country) }),
    }),
  }));

  if (!jobRes.ok) {
    await noted(() =>
      markIntegrationError(integrationId, `ServiceM8 job create failed: ${jobRes.statusText}`, "SERVICEM8"),
    );
    throw createFailed(jobRes.status, `ServiceM8 error: ${jobRes.statusText}`);
  }

  const { jobUuid, jobNumber } = await confirming(async () => {
    // The header names the job whether or not anything comes with it.
    const named = jobRes.headers.get("x-record-uuid");
    const data = await jobRes.json().catch((error) => {
      if (named) return null;
      throw error;
    });
    const uuid = named || data?.uuid;
    if (!uuid) throw new Error("ServiceM8: no job UUID returned");
    return { jobUuid: uuid as string, jobNumber: data?.generated_job_id as string | undefined };
  });

  /**
   * Adds one record to the job, and says whether ServiceM8 took it. Without a
   * clear answer it may be there, and adding it by hand would charge it twice.
   */
  const add = (record: "jobmaterial" | "jobnote", body: Record<string, unknown>) =>
    fetch(`${SM8_BASE}/${record}.json`, {
      method: "POST",
      headers,
      body: JSON.stringify({ job_uuid: jobUuid, ...body }),
    }).then(
      (res) =>
        res.ok ? "added" : createFailed(res.status, "") instanceof UnconfirmedCreateError ? "unsure" : "refused",
      () => "unsure",
    );

  // RA-7736: the contingency is not a scope item (RA-7708); post it as one
  // more material, shaped exactly like the priced lines.
  const materials = [
    ...job.scopeItems.map((item) => ({
      name: item.iicrcRef ? `${item.description} [${item.iicrcRef}]` : item.description,
      unit_price: dollars(item.unitPriceExGST),
      qty: item.quantity,
      active: 1,
      notes: item.category,
    })),
    ...(job.contingencyExGST && job.contingencyExGST > 0
      ? [
          {
            name: "Contingency",
            unit_price: dollars(job.contingencyExGST),
            qty: 1,
            active: 1,
            notes: "Commercial adjustment",
          },
        ]
      : []),
  ];
  const added = await Promise.all(materials.map((material) => add("jobmaterial", material)));

  // Post NIR summary note
  const summary = await add("jobnote", {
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
  });

  // The job is there, so it is not a failure and must not be sent again. What
  // it lacks is named, because its total is short by those lines.
  const those = (answer: string) => [
    ...materials.filter((_, i) => added[i] === answer).map((material) => material.name),
    ...(summary === answer ? ["the summary note"] : []),
  ];
  const [missing, unsure] = [those("refused"), those("unsure")];
  const warning =
    [
      missing.length &&
        `The job is in ServiceM8, but without: ${missing.join("; ")}. Add ${missing.length === 1 ? "it" : "them"} there.`,
      unsure.length &&
        `The job is in ServiceM8, but it didn't say whether it took: ${unsure.join("; ")}. Look at the job there first, and add only what isn't on it.`,
    ]
      .filter(Boolean)
      .join(" ") || undefined;
  await logSync(
    integrationId, "FULL", warning ? "PARTIAL" : "SUCCESS", 1, missing.length + unsure.length, warning, "SERVICEM8",
  ).catch((error) => console.error("[ServiceM8 NIR] sync not logged:", error));
  return { sm8JobUuid: jobUuid, sm8JobNumber: jobNumber, ...(warning && { warning }) };
}
