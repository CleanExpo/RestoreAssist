"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { History, Loader2, MoveRight, RefreshCw } from "lucide-react";
import {
  BOARD_STAGES,
  LOST_REASONS,
  failureText,
  fetchHistory,
  fetchJobChoices,
  stageLabel,
  type BoardFailure,
  type BoardLead,
  type LeadStage,
  type MovePatch,
  type MoveResult,
} from "@/lib/leads/board-client";
import type { LeadJobChoice } from "@/lib/leads/lead-job-choices";
import type { LeadStageHistoryItem } from "@/lib/leads/lead-history";

const SOURCE_LABELS: Record<BoardLead["source"], string> = {
  INSURER_WORK_ORDER: "Insurer work order",
  HIPAGES: "hipages",
  WEB: "Website",
  EMAIL: "Email",
  PHONE: "Phone",
  REFERRAL: "Referral",
};

const OTHER = "Other";

/** "Today", "1 day", "5 days" in this stage. */
export function timeInStage(stageChangedAt: string, now: Date = new Date()): string {
  const days = Math.floor((now.getTime() - Date.parse(stageChangedAt)) / 86_400_000);
  if (!Number.isFinite(days) || days < 1) return "In this stage since today";
  return `In this stage for ${days} ${days === 1 ? "day" : "days"}`;
}

type Props = {
  lead: BoardLead;
  /** Reloads the person asked for; each one clears a message it answered. */
  reloads: number;
  onMove: (lead: BoardLead, patch: MovePatch) => Promise<MoveResult>;
  onReload: () => void;
};

type JobsState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ok"; jobs: LeadJobChoice[] }
  | { kind: "error"; failure: BoardFailure };

type HistoryState =
  | { kind: "closed" }
  | { kind: "loading" }
  | { kind: "ok"; rows: LeadStageHistoryItem[] }
  | { kind: "error"; failure: BoardFailure };

export function LeadCard({ lead, reloads, onMove, onReload }: Props) {
  const ids = useId();
  const targets = BOARD_STAGES.filter((s) => s.stage !== lead.stage);
  const [target, setTarget] = useState<LeadStage | "">("");
  const [jobId, setJobId] = useState("");
  const [jobs, setJobs] = useState<JobsState>({ kind: "idle" });
  const [reason, setReason] = useState("");
  const [otherReason, setOtherReason] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [failure, setFailure] = useState<BoardFailure | null>(null);
  const [readOnly, setReadOnly] = useState(false);
  const [history, setHistory] = useState<HistoryState>({ kind: "closed" });
  const messageRef = useRef<HTMLParagraphElement>(null);
  // One guard for every read this card starts. Each view keeps a counter: a
  // newer read of that view, closing it, or a reset (a new copy of the lead or
  // a reload) moves the counter on, and an answer is accepted only while its
  // own counter value is still current. So no late answer can bring back a
  // view the person or a reload has moved past.
  const reads = useRef({ history: 0, jobs: 0 });
  const beginRead = (view: "history" | "jobs") => ++reads.current[view];
  const isCurrent = (view: "history" | "jobs", token: number) => reads.current[view] === token;

  // A new copy of the lead, or a reload the person asked for, starts a fresh
  // choice: nothing read before it (jobs, history, a failed-move message) is
  // kept, so the card never shows something the reload has made stale.
  useEffect(() => {
    setTarget("");
    setJobId("");
    setJobs({ kind: "idle" });
    setReason("");
    setOtherReason("");
    setFailure(null);
    setHistory({ kind: "closed" });
    beginRead("history");
    beginRead("jobs");
  }, [lead.id, lead.updatedAt, reloads]);

  async function loadJobs() {
    const token = beginRead("jobs");
    setJobs({ kind: "loading" });
    const out = await fetchJobChoices(lead.id);
    if (!isCurrent("jobs", token)) return;
    setJobs(out.ok ? { kind: "ok", jobs: out.data } : { kind: "error", failure: out });
  }

  async function toggleHistory() {
    if (history.kind !== "closed") {
      beginRead("history");
      setHistory({ kind: "closed" });
      return;
    }
    const token = beginRead("history");
    setHistory({ kind: "loading" });
    const out = await fetchHistory(lead.id);
    if (!isCurrent("history", token)) return;
    setHistory(out.ok ? { kind: "ok", rows: out.data } : { kind: "error", failure: out });
  }

  function chooseTarget(next: LeadStage | "") {
    setTarget(next);
    setFailure(null);
    if (next === "WON" && jobs.kind === "idle") void loadJobs();
  }

  const lostReason = reason === OTHER ? otherReason.trim() : reason;
  const ready =
    target !== "" &&
    (target !== "WON" || jobId !== "") &&
    (target !== "LOST" || (lostReason.length >= 1 && lostReason.length <= 500));

  async function submit() {
    if (!ready || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setFailure(null);
    const patch: MovePatch =
      target === "WON"
        ? { stage: "WON", inspectionId: jobId }
        : target === "LOST"
          ? { stage: "LOST", lostReason }
          : { stage: target as Exclude<LeadStage, "WON" | "LOST"> };
    try {
      const out = await onMove(lead, patch);
      if (!out.ok) {
        setFailure(out);
        if (out.readOnly) setReadOnly(true);
        requestAnimationFrame(() => messageRef.current?.focus());
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <article
      aria-busy={busy}
      className="space-y-3 rounded-lg border border-neutral-200 bg-white p-3 text-sm shadow-sm dark:border-slate-700 dark:bg-slate-900"
    >
      <header className="space-y-1">
        <h3
          id={`lead-${lead.id}-heading`}
          tabIndex={-1}
          className="font-semibold text-neutral-900 outline-none focus-visible:ring-2 focus-visible:ring-primary dark:text-slate-100"
        >
          {lead.summary}
        </h3>
        <p className="text-xs text-neutral-600 dark:text-slate-400">
          {SOURCE_LABELS[lead.source]} · {timeInStage(lead.stageChangedAt)}
        </p>
        <Link
          href={`/dashboard/clients/${encodeURIComponent(lead.clientId)}`}
          className="text-xs font-medium text-primary underline-offset-2 hover:underline"
        >
          Client
        </Link>
      </header>

      {lead.stage === "WON" ? (
        <p className="text-xs text-neutral-600 dark:text-slate-400">Won leads stay won.</p>
      ) : (
        <div className="space-y-2">
          <label htmlFor={`${ids}-target`} className="block text-xs font-medium">
            Move to
          </label>
          <select
            id={`${ids}-target`}
            value={target}
            disabled={busy || readOnly}
            onChange={(e) => chooseTarget(e.target.value as LeadStage | "")}
            className="min-h-11 w-full rounded-md border border-neutral-300 bg-white px-2 dark:border-slate-600 dark:bg-slate-800"
          >
            <option value="">Choose a stage</option>
            {targets.map((s) => (
              <option key={s.stage} value={s.stage}>
                {s.label}
              </option>
            ))}
          </select>

          {target === "WON" && (
            <div className="space-y-1">
              {jobs.kind === "loading" && <p className="text-xs">Loading jobs…</p>}
              {jobs.kind === "error" && (
                <div className="space-y-1">
                  <p role="alert" className="text-xs text-red-700 dark:text-red-400">
                    {failureText(jobs.failure)}
                  </p>
                  <button
                    type="button"
                    onClick={() => void loadJobs()}
                    className="inline-flex min-h-11 items-center gap-1 text-xs font-medium text-primary"
                  >
                    <RefreshCw className="h-3 w-3" aria-hidden />
                    Retry
                  </button>
                </div>
              )}
              {jobs.kind === "ok" && jobs.jobs.length === 0 && (
                <p className="text-xs">
                  No job for this client yet. Ask whoever is creating it, or{" "}
                  <Link href="/dashboard/inspections/new" className="font-medium text-primary underline">
                    create it now
                  </Link>
                  .
                </p>
              )}
              {jobs.kind === "ok" && jobs.jobs.length > 0 && (
                <>
                  <label htmlFor={`${ids}-job`} className="block text-xs font-medium">
                    Job this lead became
                  </label>
                  <select
                    id={`${ids}-job`}
                    value={jobId}
                    disabled={busy}
                    onChange={(e) => setJobId(e.target.value)}
                    className="min-h-11 w-full rounded-md border border-neutral-300 bg-white px-2 dark:border-slate-600 dark:bg-slate-800"
                  >
                    <option value="">Choose a job</option>
                    {jobs.jobs.map((job) => (
                      <option key={job.id} value={job.id}>
                        {job.inspectionNumber} · {job.propertyAddress}
                      </option>
                    ))}
                  </select>
                </>
              )}
            </div>
          )}

          {target === "LOST" && (
            <div className="space-y-1">
              <label htmlFor={`${ids}-reason`} className="block text-xs font-medium">
                Why was it lost?
              </label>
              <select
                id={`${ids}-reason`}
                value={reason}
                disabled={busy}
                onChange={(e) => setReason(e.target.value)}
                className="min-h-11 w-full rounded-md border border-neutral-300 bg-white px-2 dark:border-slate-600 dark:bg-slate-800"
              >
                <option value="">Choose a reason</option>
                {LOST_REASONS.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
                <option value={OTHER}>Other</option>
              </select>
              {reason === OTHER && (
                <>
                  <label htmlFor={`${ids}-other`} className="block text-xs font-medium">
                    Reason
                  </label>
                  <input
                    id={`${ids}-other`}
                    value={otherReason}
                    maxLength={500}
                    disabled={busy}
                    onChange={(e) => setOtherReason(e.target.value)}
                    aria-describedby={`${ids}-other-hint`}
                    className="min-h-11 w-full rounded-md border border-neutral-300 px-2 dark:border-slate-600 dark:bg-slate-800"
                  />
                  <p id={`${ids}-other-hint`} className="text-xs text-neutral-600 dark:text-slate-400">
                    Do not record health or personal details.
                  </p>
                </>
              )}
            </div>
          )}

          <button
            type="button"
            onClick={() => void submit()}
            disabled={!ready || busy || readOnly}
            className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-primary px-3 text-sm font-semibold text-primary-foreground disabled:opacity-50"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <MoveRight className="h-4 w-4" aria-hidden />}
            Move
          </button>
        </div>
      )}

      {failure && (
        <div className="space-y-1">
          <p ref={messageRef} tabIndex={-1} role="alert" className="text-xs text-red-700 outline-none dark:text-red-400">
            {failureText(failure)}
            {failure.signIn && (
              <>
                {" "}
                <Link href="/login" className="font-medium underline">
                  Sign in
                </Link>
              </>
            )}
          </p>
          {failure.reload && (
            <button
              type="button"
              onClick={onReload}
              className="inline-flex min-h-11 items-center gap-1 text-xs font-medium text-primary"
            >
              <RefreshCw className="h-3 w-3" aria-hidden />
              Reload the board
            </button>
          )}
        </div>
      )}

      <div>
        <button
          type="button"
          aria-expanded={history.kind !== "closed"}
          onClick={() => void toggleHistory()}
          className="inline-flex min-h-11 items-center gap-1 text-xs font-medium text-neutral-700 dark:text-slate-300"
        >
          <History className="h-3 w-3" aria-hidden />
          {history.kind === "closed" ? "Show history" : "Hide history"}
        </button>
        {history.kind === "loading" && <p className="text-xs">Loading history…</p>}
        {history.kind === "error" && <p role="alert" className="text-xs text-red-700 dark:text-red-400">{failureText(history.failure)}</p>}
        {history.kind === "ok" && history.rows.length === 0 && (
          <p className="text-xs">No moves recorded yet.</p>
        )}
        {history.kind === "ok" && history.rows.length > 0 && (
          <ol className="space-y-1 text-xs">
            {history.rows.map((row, i) => (
              <li key={`${row.changedAt}-${i}`}>
                {stageLabel(row.fromStage)} to {stageLabel(row.toStage)},{" "}
                {new Date(row.changedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })} by{" "}
                {row.viaPlatformOperator ? "RestoreAssist support" : row.changedBy?.name ?? "a former staff member"}
              </li>
            ))}
          </ol>
        )}
      </div>
    </article>
  );
}
