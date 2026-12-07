/**
 * RA-8011 Slice A: the only path from a request body to a Lead row.
 *
 * Each parser takes an allow-list of keys and refuses everything else, so a
 * body can never set who created a lead, when its stage changed, or its id.
 * A new lead always starts at NEW with no job. Stage rules mirror the row
 * checks in the migration: LOST needs a reason, WON needs a job, and moving to
 * any other stage clears both.
 *
 * Errors name the field with a fixed message and never repeat what was sent,
 * so a refusal can be logged without copying a client's details into the log.
 */
import type { LeadSource, LeadStage } from "@prisma/client";

export const LEAD_STAGES = [
  "NEW",
  "CONTACTED",
  "INSPECTION_BOOKED",
  "QUOTED",
  "WON",
  "LOST",
] as const satisfies readonly LeadStage[];

export const LEAD_SOURCES = [
  "INSURER_WORK_ORDER",
  "HIPAGES",
  "WEB",
  "EMAIL",
  "PHONE",
  "REFERRAL",
] as const satisfies readonly LeadSource[];

export const SUMMARY_MAX = 500;
export const NOTES_MAX = 5000;
export const LOST_REASON_MAX = 500;
const ID_MAX = 200;

export type LeadInputFailure = { ok: false; fields: Record<string, string> };

/**
 * An id as a lead, client or job id may be: 1..200 characters, no NUL (which
 * Postgres TEXT refuses, turning a bad id into a 500). Not trimmed: an id is
 * matched exactly. Anything else cannot name a row.
 */
export function parseLeadId(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length >= 1 &&
    value.length <= ID_MAX &&
    !hasNul(value)
    ? value
    : undefined;
}

export type LeadCreateData = {
  clientId: string;
  source: LeadSource;
  summary: string;
  notes: string | null;
};

export type LeadUpdateData = {
  source?: LeadSource;
  summary?: string;
  notes?: string | null;
  stage?: LeadStage;
  lostReason?: string | null;
  inspectionId?: string | null;
};

const MESSAGES = {
  body: "Send the lead as a JSON object.",
  empty: "Nothing to change.",
  notAllowed: "This field cannot be set here.",
  unknown: "The lead has fields this form does not take.",
  clientId: "Choose a client.",
  source: "Choose where the lead came from.",
  summary: `Enter a summary of up to ${SUMMARY_MAX} characters.`,
  notes: `Notes can be up to ${NOTES_MAX} characters.`,
  stage: "Choose a pipeline stage.",
  lostReasonNeeded: `Say why the lead was lost, in up to ${LOST_REASON_MAX} characters.`,
  lostReasonNotLost: "Only a lead being marked LOST takes a reason.",
  jobNeeded: "Choose the job this lead became.",
  jobNotWon: "Only a lead being marked WON takes a job.",
} as const;

const CREATE_KEYS = new Set(["clientId", "source", "summary", "notes"]);
const UPDATE_KEYS = new Set([
  "source",
  "summary",
  "notes",
  "stage",
  "lostReason",
  "inspectionId",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Postgres TEXT cannot hold a NUL character; letting one through turns a bad
 * body into a database error (500) instead of a field error (400).
 */
function hasNul(value: string): boolean {
  return value.includes("\u0000");
}

/** A trimmed string of 1..max characters, or undefined. */
function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string" || hasNul(value)) return undefined;
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= max ? trimmed : undefined;
}

/** Notes: absent, null or blank become null; otherwise a trimmed string up to the cap. */
function notes(value: unknown): { ok: true; value: string | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "string" || hasNul(value)) return { ok: false };
  const trimmed = value.trim();
  if (trimmed.length === 0) return { ok: true, value: null };
  return trimmed.length <= NOTES_MAX ? { ok: true, value: trimmed } : { ok: false };
}

function oneOf<T extends string>(list: readonly T[], value: unknown): T | undefined {
  return typeof value === "string" && (list as readonly string[]).includes(value)
    ? (value as T)
    : undefined;
}

/**
 * Lead fields a body may never set, named in the error because the names are
 * ours. Any other unexpected key is reported under `body` without its name,
 * since a key is caller input and could carry personal details.
 */
const PROTECTED_KEYS = new Set([
  "id",
  "clientId",
  "createdByUserId",
  "stage",
  "lostReason",
  "inspectionId",
  "stageChangedAt",
  "createdAt",
  "updatedAt",
  "userId",
  "workspaceId",
]);

function refuseUnknown(
  body: Record<string, unknown>,
  allowed: Set<string>,
  fields: Record<string, string>,
): void {
  for (const key of Object.keys(body)) {
    if (allowed.has(key)) continue;
    if (PROTECTED_KEYS.has(key)) fields[key] = MESSAGES.notAllowed;
    else fields.body = MESSAGES.unknown;
  }
}

export function parseLeadCreate(
  body: unknown,
): { ok: true; data: LeadCreateData } | LeadInputFailure {
  if (!isPlainObject(body)) return { ok: false, fields: { body: MESSAGES.body } };
  const fields: Record<string, string> = {};
  refuseUnknown(body, CREATE_KEYS, fields);
  if (Object.keys(fields).length > 0) return { ok: false, fields };

  const clientId = text(body.clientId, ID_MAX);
  const source = oneOf(LEAD_SOURCES, body.source);
  const summary = text(body.summary, SUMMARY_MAX);
  const parsedNotes = notes(body.notes);

  if (!clientId) fields.clientId = MESSAGES.clientId;
  if (!source) fields.source = MESSAGES.source;
  if (!summary) fields.summary = MESSAGES.summary;
  if (!parsedNotes.ok) fields.notes = MESSAGES.notes;
  if (!clientId || !source || !summary || !parsedNotes.ok) return { ok: false, fields };

  return { ok: true, data: { clientId, source, summary, notes: parsedNotes.value } };
}

export function parseLeadUpdate(
  body: unknown,
): { ok: true; data: LeadUpdateData } | LeadInputFailure {
  if (!isPlainObject(body)) return { ok: false, fields: { body: MESSAGES.body } };
  const fields: Record<string, string> = {};
  refuseUnknown(body, UPDATE_KEYS, fields);
  if (Object.keys(fields).length > 0) return { ok: false, fields };
  if (Object.keys(body).length === 0) return { ok: false, fields: { body: MESSAGES.empty } };

  const data: LeadUpdateData = {};

  if ("summary" in body) {
    const summary = text(body.summary, SUMMARY_MAX);
    if (summary) data.summary = summary;
    else fields.summary = MESSAGES.summary;
  }
  if ("source" in body) {
    const source = oneOf(LEAD_SOURCES, body.source);
    if (source) data.source = source;
    else fields.source = MESSAGES.source;
  }
  if ("notes" in body) {
    const parsed = notes(body.notes);
    if (parsed.ok) data.notes = parsed.value;
    else fields.notes = MESSAGES.notes;
  }

  const hasStage = "stage" in body;
  const stage = hasStage ? oneOf(LEAD_STAGES, body.stage) : undefined;
  if (hasStage && !stage) fields.stage = MESSAGES.stage;

  // Beside a stage move, a null only repeats the clear that every non-LOST or
  // non-WON move makes, so it is accepted: that keeps this parser true of its
  // own output, which the service re-parses (RA-8011 discovery, kind A).
  // Without a stage nothing would be cleared, so it is refused as before.
  const clearsWithStage = (value: unknown) => hasStage && value === null;
  if ("lostReason" in body && stage !== "LOST" && !clearsWithStage(body.lostReason)) {
    fields.lostReason = MESSAGES.lostReasonNotLost;
  }
  if ("inspectionId" in body && stage !== "WON" && !clearsWithStage(body.inspectionId)) {
    fields.inspectionId = MESSAGES.jobNotWon;
  }

  if (stage === "LOST") {
    const reason = text(body.lostReason, LOST_REASON_MAX);
    if (reason) Object.assign(data, { stage, lostReason: reason, inspectionId: null });
    else fields.lostReason = MESSAGES.lostReasonNeeded;
  } else if (stage === "WON") {
    const job = text(body.inspectionId, ID_MAX);
    if (job) Object.assign(data, { stage, inspectionId: job, lostReason: null });
    else fields.inspectionId = MESSAGES.jobNeeded;
  } else if (stage) {
    Object.assign(data, { stage, lostReason: null, inspectionId: null });
  }

  if (Object.keys(fields).length > 0) return { ok: false, fields };
  return { ok: true, data };
}
