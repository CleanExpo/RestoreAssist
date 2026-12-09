/**
 * RA-8011 Slice B: the shapes a lead leaves the API in, and the one mapper
 * for each.
 *
 * Three shapes, by what the caller needs:
 *   LeadCreatedDto  the 201 body of a create. Minimal on purpose: the body is
 *                   cached 24 hours by the idempotency store, so it carries no
 *                   summary and no notes.
 *   LeadListItem    one row of the list. No notes and no lostReason, so a page
 *                   of leads never ships free text the board does not show.
 *   LeadDto         one lead, for a single read and for an edit.
 *
 * Every mapper names its fields, so a column added to the model later is not
 * returned until someone adds it here. `createdByUserId` is never returned.
 */
import type { LeadSource, LeadStage } from "@prisma/client";

export type LeadDto = {
  id: string;
  clientId: string;
  stage: LeadStage;
  source: LeadSource;
  summary: string;
  notes: string | null;
  lostReason: string | null;
  inspectionId: string | null;
  stageChangedAt: Date;
  createdAt: Date;
  updatedAt: Date;
};

export type LeadListItem = Pick<
  LeadDto,
  | "id"
  | "clientId"
  | "stage"
  | "source"
  | "summary"
  | "inspectionId"
  | "stageChangedAt"
  | "createdAt"
  | "updatedAt"
>;

export type LeadCreatedDto = Pick<
  LeadDto,
  "id" | "clientId" | "stage" | "source" | "createdAt" | "updatedAt"
>;

/** The columns each shape reads, so a query selects exactly what it maps. */
export const LEAD_DTO_SELECT = {
  id: true,
  clientId: true,
  stage: true,
  source: true,
  summary: true,
  notes: true,
  lostReason: true,
  inspectionId: true,
  stageChangedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

export const LEAD_LIST_SELECT = {
  id: true,
  clientId: true,
  stage: true,
  source: true,
  summary: true,
  inspectionId: true,
  stageChangedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

export const LEAD_CREATED_SELECT = {
  id: true,
  clientId: true,
  stage: true,
  source: true,
  createdAt: true,
  updatedAt: true,
} as const;

export function toLeadDto(row: LeadDto): LeadDto {
  return {
    id: row.id,
    clientId: row.clientId,
    stage: row.stage,
    source: row.source,
    summary: row.summary,
    notes: row.notes,
    lostReason: row.lostReason,
    inspectionId: row.inspectionId,
    stageChangedAt: row.stageChangedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function toLeadListItem(row: LeadListItem): LeadListItem {
  return {
    id: row.id,
    clientId: row.clientId,
    stage: row.stage,
    source: row.source,
    summary: row.summary,
    inspectionId: row.inspectionId,
    stageChangedAt: row.stageChangedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function toLeadCreatedDto(row: LeadCreatedDto): LeadCreatedDto {
  return {
    id: row.id,
    clientId: row.clientId,
    stage: row.stage,
    source: row.source,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** The ETag of a lead: its updatedAt as a quoted ISO string. */
export function leadEtag(updatedAt: Date): string {
  return `"${updatedAt.toISOString()}"`;
}

export type IfMatch =
  | { kind: "missing" }
  | { kind: "invalid" }
  | { kind: "ok"; updatedAt: Date };

/**
 * Reads an `If-Match` header. Absent, blank or a weak (`W/`) tag is "missing",
 * because a weak tag does not promise the same bytes and a compare-and-set
 * must not accept it. The quoted or the bare ISO string is accepted. Anything
 * that is not a round-trippable ISO instant is "invalid".
 */
export function parseIfMatch(header: string | null): IfMatch {
  if (header === null) return { kind: "missing" };
  const raw = header.trim();
  if (raw === "" || /^w\//i.test(raw)) return { kind: "missing" };
  const bare = raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2
    ? raw.slice(1, -1)
    : raw;
  const parsed = new Date(bare);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== bare) {
    return { kind: "invalid" };
  }
  return { kind: "ok", updatedAt: parsed };
}
