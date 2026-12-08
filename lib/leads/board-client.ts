/**
 * RA-8011 Slice C: the pipeline board's calls to the lead API, and how each
 * answer becomes a message a person can act on. Browser-side; no React here,
 * so every rule below is tested without rendering.
 *
 * Moves go only through PATCH /api/leads/[id], always with If-Match built by
 * the server's own `leadEtag`, so a move can never skip the stale check. A
 * card moves only when the server agrees. When a reply is lost (timeout,
 * network, 5xx) the lead is read back: if it already has the new stage the
 * move counts as done; otherwise the board says it could not confirm and asks
 * for a reload. A failed load is an error, never an empty column.
 */
import { leadEtag } from "./lead-dto";
import type { LeadDto } from "./lead-dto";
import type { LeadJobChoice } from "./lead-job-choices";
import type { LeadOrphanItem, LeadOrphanReport } from "./lead-orphans";
import type { LeadStageHistoryItem } from "./lead-history";
import { reportClientError } from "@/lib/observability";

export type LeadStage = LeadDto["stage"];

/** A lead as the list returns it over JSON. */
export type BoardLead = {
  id: string;
  clientId: string;
  stage: LeadStage;
  source: LeadDto["source"];
  summary: string;
  inspectionId: string | null;
  stageChangedAt: string;
  createdAt: string;
  updatedAt: string;
};

export const BOARD_STAGES: readonly { stage: LeadStage; label: string }[] = [
  { stage: "NEW", label: "New" },
  { stage: "CONTACTED", label: "Contacted" },
  { stage: "INSPECTION_BOOKED", label: "Inspection booked" },
  { stage: "QUOTED", label: "Quoted" },
  { stage: "WON", label: "Won" },
  { stage: "LOST", label: "Lost" },
];

export const stageLabel = (stage: LeadStage): string =>
  BOARD_STAGES.find((s) => s.stage === stage)?.label ?? stage;

/** Leads per column page. */
export const BOARD_PAGE_SIZE = 50;
/** How long a move waits for its reply before reading the lead back. */
export const MOVE_TIMEOUT_MS = 15_000;

export const LOST_REASONS = [
  "Price",
  "Timing",
  "Chose another provider",
  "Insurer declined",
  "No response",
] as const;

export type BoardFailure = {
  ok: false;
  status: number;
  code: string | null;
  message: string;
  eventId: string | null;
  fields: Record<string, string> | null;
  /** Show a Reload button: what the board shows may be out of date. */
  reload: boolean;
  /** The session has ended: link to sign in. */
  signIn: boolean;
  /** The caller may read this lead but not change it. */
  readOnly: boolean;
};

export type Fetcher = typeof fetch;

export const MESSAGES = {
  signIn: "Your session has ended. Sign in again to keep working.",
  moveFailed: "Could not move this lead. Try again.",
  unconfirmed: "We could not confirm the move. Reload the board.",
  loadFailed: "Could not load this list. Try again.",
  wrongJob: "That job is not linked to this client. Choose another job.",
} as const;

type ErrorBody = {
  error?: { code?: string; message?: string; eventId?: string; fields?: Record<string, string> };
};

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** Turn a refused reply into the message the board shows. */
export function describeFailure(
  status: number,
  body: unknown,
  fallback: string = MESSAGES.moveFailed,
): BoardFailure {
  const error = (body as ErrorBody | null)?.error ?? {};
  const base: BoardFailure = {
    ok: false,
    status,
    code: error.code ?? null,
    message: fallback,
    eventId: error.eventId ?? null,
    fields: error.fields ?? null,
    reload: false,
    signIn: false,
    readOnly: false,
  };
  if (status === 401) return { ...base, message: MESSAGES.signIn, signIn: true };
  if (status === 409) {
    const final = error.code === "LEAD_WON_FINAL" || error.code === "INSPECTION_ALREADY_WON";
    return { ...base, message: error.message ?? fallback, reload: !final };
  }
  if (status === 403 && error.code === "LEAD_READ_ONLY") {
    return { ...base, message: error.message ?? fallback, readOnly: true };
  }
  if (status === 404 && error.fields?.inspectionId) {
    return { ...base, message: MESSAGES.wrongJob };
  }
  if (status === 400 && error.fields) {
    return { ...base, message: Object.values(error.fields).join(" ") };
  }
  return base;
}

/** "Error ID <id>" for a generic failure, so support can find the log line. */
export function failureText(failure: BoardFailure): string {
  const generic =
    failure.message === MESSAGES.moveFailed ||
    failure.message === MESSAGES.loadFailed ||
    failure.message === MESSAGES.unconfirmed;
  return generic && failure.eventId
    ? `${failure.message} Error ID ${failure.eventId}.`
    : failure.message;
}

function thrown(err: unknown, stage: string, message: string): BoardFailure {
  void reportClientError(err, { route: "/dashboard/leads", stage });
  return describeFailure(0, null, message);
}

function isAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

export type ColumnPage = { ok: true; leads: BoardLead[]; total: number };

/** One page of one column, the caller's own organisation only. */
export async function fetchColumn(
  stage: LeadStage,
  page: number,
  options: { signal?: AbortSignal; fetcher?: Fetcher } = {},
): Promise<ColumnPage | BoardFailure> {
  const fetcher = options.fetcher ?? fetch;
  const query = new URLSearchParams({
    stage,
    page: String(page),
    limit: String(BOARD_PAGE_SIZE),
    scope: "own",
  });
  let res: Response;
  try {
    res = await fetcher(`/api/leads?${query}`, { signal: options.signal, cache: "no-store" });
  } catch (err) {
    if (isAbort(err)) throw err;
    return thrown(err, "leads-board-list", MESSAGES.loadFailed);
  }
  const body = await readJson(res);
  if (!res.ok) return describeFailure(res.status, body, MESSAGES.loadFailed);
  const data = body as { leads?: BoardLead[]; pagination?: { total?: number } } | null;
  if (!data || !Array.isArray(data.leads) || typeof data.pagination?.total !== "number") {
    return thrown(new Error("lead list reply was not a list"), "leads-board-list", MESSAGES.loadFailed);
  }
  return { ok: true, leads: data.leads, total: data.pagination.total };
}

/**
 * Rows of one needs-attention kind as shown: leads of the same client and stage
 * become one line with a count, so 50 leads of one archived client read as one
 * line, not 50 identical ones. A row with a job stays its own line, because
 * each job has its own link. Order is first appearance.
 */
export function groupOrphanRows(items: LeadOrphanItem[]): { item: LeadOrphanItem; count: number }[] {
  const rows: { item: LeadOrphanItem; count: number }[] = [];
  const byKey = new Map<string, { item: LeadOrphanItem; count: number }>();
  for (const item of items) {
    if (item.inspectionId) {
      rows.push({ item, count: 1 });
      continue;
    }
    const key = `${item.clientId}\u0000${item.stage}`;
    const row = byKey.get(key);
    if (row) row.count += 1;
    else {
      const next = { item, count: 1 };
      byKey.set(key, next);
      rows.push(next);
    }
  }
  return rows;
}

/** Add a page to what is shown, keeping each lead once, in arrival order. */
export function mergeById(shown: BoardLead[], next: BoardLead[]): BoardLead[] {
  const seen = new Set(shown.map((l) => l.id));
  return [...shown, ...next.filter((l) => !seen.has(l.id) && (seen.add(l.id), true))];
}

export type MovePatch =
  | { stage: Exclude<LeadStage, "WON" | "LOST"> }
  | { stage: "WON"; inspectionId: string }
  | { stage: "LOST"; lostReason: string };

export type MoveResult = { ok: true; lead: BoardLead } | BoardFailure;

/** Keep only the fields the board shows: a single read also carries notes and a loss reason. */
function toBoardLead(l: BoardLead): BoardLead {
  return {
    id: l.id,
    clientId: l.clientId,
    stage: l.stage,
    source: l.source,
    summary: l.summary,
    inspectionId: l.inspectionId,
    stageChangedAt: l.stageChangedAt,
    createdAt: l.createdAt,
    updatedAt: l.updatedAt,
  };
}

/**
 * Whether a lead read back after a lost reply shows this move landed: it has
 * changed since the board sent the move, and it now holds exactly what was
 * asked for (the stage, and for Won the job, for Lost the reason). Another
 * writer's different job or reason is not this move.
 */
function showsMove(before: BoardLead, after: BoardLead & { lostReason?: string | null }, patch: MovePatch): boolean {
  if (after.updatedAt === before.updatedAt || after.stage !== patch.stage) return false;
  if (patch.stage === "WON") return after.inspectionId === patch.inspectionId;
  if (patch.stage === "LOST") return after.lostReason === patch.lostReason;
  return true;
}

async function readBack(
  lead: BoardLead,
  patch: MovePatch,
  fetcher: Fetcher,
  eventId: string | null = null,
): Promise<MoveResult> {
  try {
    const res = await fetcher(`/api/leads/${encodeURIComponent(lead.id)}`, { cache: "no-store" });
    if (res.ok) {
      const body = (await readJson(res)) as { lead?: BoardLead & { lostReason?: string | null } } | null;
      if (body?.lead && showsMove(lead, body.lead, patch)) return { ok: true, lead: toBoardLead(body.lead) };
    }
  } catch (err) {
    void reportClientError(err, { route: "/dashboard/leads", stage: "leads-board-confirm" });
  }
  // A 5xx carries the server's error reference; keep it so support can find the log line.
  return { ...describeFailure(0, null, MESSAGES.unconfirmed), eventId, reload: true };
}

/** Move a lead. Always sends If-Match from the lead as the board last saw it. */
export async function moveLead(
  lead: BoardLead,
  patch: MovePatch,
  options: { fetcher?: Fetcher; timeoutMs?: number } = {},
): Promise<MoveResult> {
  const fetcher = options.fetcher ?? fetch;
  let res: Response;
  try {
    res = await fetcher(`/api/leads/${encodeURIComponent(lead.id)}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "If-Match": leadEtag(new Date(lead.updatedAt)),
      },
      body: JSON.stringify(patch),
      signal: AbortSignal.timeout(options.timeoutMs ?? MOVE_TIMEOUT_MS),
    });
  } catch (err) {
    void reportClientError(err, { route: "/dashboard/leads", stage: "leads-board-move" });
    return readBack(lead, patch, fetcher);
  }
  if (res.status >= 500) {
    const failed = (await readJson(res)) as ErrorBody | null;
    return readBack(lead, patch, fetcher, failed?.error?.eventId ?? null);
  }
  const body = await readJson(res);
  if (!res.ok) return describeFailure(res.status, body);
  const moved = (body as { lead?: BoardLead } | null)?.lead;
  if (!moved) return readBack(lead, patch, fetcher);
  return { ok: true, lead: toBoardLead(moved) };
}

async function getJson<T>(
  url: string,
  stage: string,
  pick: (body: unknown) => T | undefined,
  fetcher: Fetcher,
): Promise<{ ok: true; data: T } | BoardFailure> {
  let res: Response;
  try {
    res = await fetcher(url, { cache: "no-store" });
  } catch (err) {
    return thrown(err, stage, MESSAGES.loadFailed);
  }
  const body = await readJson(res);
  if (!res.ok) return describeFailure(res.status, body, MESSAGES.loadFailed);
  const data = pick(body);
  if (data === undefined) return thrown(new Error(`${stage} reply had no data`), stage, MESSAGES.loadFailed);
  return { ok: true, data };
}

export function fetchHistory(id: string, fetcher: Fetcher = fetch) {
  return getJson<LeadStageHistoryItem[]>(
    `/api/leads/${encodeURIComponent(id)}/history`,
    "leads-board-history",
    (b) => {
      const h = (b as { history?: unknown } | null)?.history;
      return Array.isArray(h) ? (h as LeadStageHistoryItem[]) : undefined;
    },
    fetcher,
  );
}

export function fetchJobChoices(id: string, fetcher: Fetcher = fetch) {
  return getJson<LeadJobChoice[]>(
    `/api/leads/${encodeURIComponent(id)}/jobs`,
    "leads-board-jobs",
    (b) => {
      const j = (b as { jobs?: unknown } | null)?.jobs;
      return Array.isArray(j) ? (j as LeadJobChoice[]) : undefined;
    },
    fetcher,
  );
}

export function fetchOrphans(fetcher: Fetcher = fetch) {
  return getJson<LeadOrphanReport>(
    "/api/leads/orphans",
    "leads-board-orphans",
    (b) => {
      const r = (b as { report?: LeadOrphanReport } | null)?.report;
      return r && typeof r === "object" && r.kinds ? r : undefined;
    },
    fetcher,
  );
}

/** Nothing needs attention only when the report loaded whole and empty. */
export function orphanReportIsClear(report: LeadOrphanReport): boolean {
  return Object.values(report.kinds).every((k) => k.count === 0 && !k.truncated);
}
