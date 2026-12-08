"use client";

import Link from "next/link";
import { Component, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, KanbanSquare, RefreshCw } from "lucide-react";
import { DashboardListPageHeader } from "@/app/dashboard/components/DashboardListPageHeader";
import { SimpleDashboardPageFrame } from "@/app/dashboard/components/SimpleDashboardPageFrame";
import {
  BOARD_STAGES,
  failureText,
  fetchColumn,
  fetchOrphans,
  groupOrphanRows,
  mergeById,
  moveLead,
  orphanReportIsClear,
  stageLabel,
  type BoardFailure,
  type BoardLead,
  type LeadStage,
  type MovePatch,
  type MoveResult,
} from "@/lib/leads/board-client";
import type { LeadOrphanKind, LeadOrphanReport } from "@/lib/leads/lead-orphans";
import { reportClientError } from "@/lib/observability";
import { LeadCard } from "./LeadCard";

type Column = {
  status: "loading" | "ok" | "error";
  leads: BoardLead[];
  total: number;
  pages: number;
  failure: BoardFailure | null;
  loadingMore: boolean;
};

type Columns = Record<LeadStage, Column>;

const EMPTY: Column = { status: "loading", leads: [], total: 0, pages: 1, failure: null, loadingMore: false };

const initialColumns = (): Columns =>
  Object.fromEntries(BOARD_STAGES.map((s) => [s.stage, { ...EMPTY }])) as Columns;

export const ORPHAN_COPY: Record<LeadOrphanKind, { title: string; detail: string }> = {
  CLIENT_ARCHIVED: {
    title: "Open leads on archived clients",
    detail: "The client is archived, so nobody is working these leads.",
  },
  CLIENT_OWNER_LEFT: {
    title: "Open leads whose client's owner has left",
    detail: "The staff member who owns the client has left and nobody else on the client's team can pick these up.",
  },
  WON_JOB_GONE: {
    title: "Won leads whose job was deleted",
    detail: "A won lead's job was deleted. Won leads cannot be relinked, so these stay listed as a record.",
  },
  WON_JOB_DETACHED: {
    title: "Won leads whose job moved to another client",
    detail: "The job this lead was won into now belongs to another client, or to none.",
  },
  JOB_WITHOUT_LEAD: {
    title: "Jobs with no lead won into them",
    detail: "A job was created for a client with an open lead, but the lead was never marked won.",
  },
};

/** Keeps one broken card from taking the whole board down. */
class ColumnBoundary extends Component<{ label: string; children: ReactNode }, { broken: boolean }> {
  state = { broken: false };
  static getDerivedStateFromError() {
    return { broken: true };
  }
  componentDidCatch(error: unknown) {
    void reportClientError(error, { route: "/dashboard/leads", stage: "leads-board-render" });
  }
  render() {
    if (this.state.broken) {
      return (
        <p role="alert" className="text-sm text-red-700 dark:text-red-400">
          The {this.props.label} column could not be shown. Reload the page.
        </p>
      );
    }
    return this.props.children;
  }
}

export function LeadBoard() {
  const [columns, setColumns] = useState<Columns>(initialColumns);
  const [status, setStatus] = useState("");
  const [focusId, setFocusId] = useState<string | null>(null);
  // The board owns when its views are refreshed, so no view keeps state a
  // reload or a move has made stale. `reloads` counts reloads the person asked
  // for (a card drops a message the reload answered, even when its lead came
  // back unchanged). `refresh` also counts successful moves: the needs-attention
  // report depends on every lead, so it is re-read after either.
  const [reloads, setReloads] = useState(0);
  const [moves, setMoves] = useState(0);
  const refresh = reloads + moves;
  const generation = useRef<Record<string, number>>({});
  const controllers = useRef<Record<string, AbortController>>({});
  const columnsRef = useRef(columns);
  columnsRef.current = columns;

  const patchColumn = useCallback((stage: LeadStage, change: (c: Column) => Column) => {
    setColumns((all) => ({ ...all, [stage]: change(all[stage]) }));
  }, []);

  /** Load pages 1..pages of a column. A newer load or a move discards this one. */
  const loadColumn = useCallback(
    async (stage: LeadStage, pages: number) => {
      const gen = (generation.current[stage] ?? 0) + 1;
      generation.current[stage] = gen;
      controllers.current[stage]?.abort();
      const controller = new AbortController();
      controllers.current[stage] = controller;
      patchColumn(stage, (c) => ({ ...c, status: c.status === "ok" ? "ok" : "loading", failure: null }));

      let leads: BoardLead[] = [];
      let total = 0;
      for (let page = 1; page <= pages; page++) {
        let out;
        try {
          out = await fetchColumn(stage, page, { signal: controller.signal });
        } catch {
          return; // Aborted by a newer load.
        }
        if (generation.current[stage] !== gen) return;
        if (!out.ok) {
          patchColumn(stage, (c) => ({ ...c, status: "error", failure: out }));
          return;
        }
        leads = mergeById(leads, out.leads);
        total = out.total;
        if (out.leads.length === 0) break;
      }
      if (generation.current[stage] !== gen) return;
      patchColumn(stage, () => ({ status: "ok", leads, total, pages, failure: null, loadingMore: false }));
    },
    [patchColumn],
  );

  const loadMore = useCallback(
    async (stage: LeadStage) => {
      const current = columnsRef.current[stage];
      const gen = generation.current[stage] ?? 0;
      const next = current.pages + 1;
      patchColumn(stage, (c) => ({ ...c, loadingMore: true }));
      let out;
      try {
        out = await fetchColumn(stage, next);
      } catch {
        return;
      }
      if (generation.current[stage] !== gen) return;
      if (!out.ok) {
        patchColumn(stage, (c) => ({ ...c, loadingMore: false, failure: out }));
        return;
      }
      patchColumn(stage, (c) => ({
        ...c,
        leads: mergeById(c.leads, out.leads),
        total: out.total,
        pages: next,
        loadingMore: false,
        failure: null,
      }));
    },
    [patchColumn],
  );

  const reloadAll = useCallback(() => {
    setReloads((n) => n + 1);
    for (const { stage } of BOARD_STAGES) void loadColumn(stage, columnsRef.current[stage].pages);
  }, [loadColumn]);

  useEffect(() => {
    for (const { stage } of BOARD_STAGES) void loadColumn(stage, 1);
  }, [loadColumn]);

  useEffect(() => {
    if (!focusId) return;
    document.getElementById(`lead-${focusId}-heading`)?.focus();
    setFocusId(null);
  }, [focusId, columns]);

  const onMove = useCallback(
    async (lead: BoardLead, patch: MovePatch): Promise<MoveResult> => {
      const out = await moveLead(lead, patch);
      if (!out.ok) return out;
      const from = lead.stage;
      const to = out.lead.stage;
      // Any load still in flight for either column predates this move.
      generation.current[from] = (generation.current[from] ?? 0) + 1;
      generation.current[to] = (generation.current[to] ?? 0) + 1;
      setColumns((all) => ({
        ...all,
        [from]: {
          ...all[from],
          leads: all[from].leads.filter((l) => l.id !== lead.id),
          total: Math.max(0, all[from].total - 1),
        },
        [to]: {
          ...all[to],
          leads: [out.lead, ...all[to].leads.filter((l) => l.id !== lead.id)],
          total: all[to].total + 1,
        },
      }));
      setStatus(`Moved to ${stageLabel(to)}.`);
      setFocusId(lead.id);
      setMoves((n) => n + 1);
      // Then re-read the pages already shown, so Load more continues from
      // where the server now is (named limit L-C2-1 covers other users' moves).
      void loadColumn(from, columnsRef.current[from].pages);
      void loadColumn(to, columnsRef.current[to].pages);
      return out;
    },
    [loadColumn],
  );

  return (
    <SimpleDashboardPageFrame className="space-y-6 pb-10 pt-2">
      <DashboardListPageHeader
        eyebrow="Leads"
        title="Pipeline"
        description="Every lead by stage. Move a lead when it changes; each move is recorded."
        icon={<KanbanSquare className="h-7 w-7 text-brand-harbour-500" aria-hidden />}
        primaryAction={
          <button
            type="button"
            onClick={reloadAll}
            className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground hover:opacity-95"
          >
            <RefreshCw className="h-4 w-4" aria-hidden />
            Reload
          </button>
        }
      />

      <p role="status" aria-live="polite" className="sr-only">
        {status}
      </p>

      <NeedsAttention refresh={refresh} />

      <div className="flex snap-x gap-4 overflow-x-auto pb-4">
        {BOARD_STAGES.map(({ stage, label }) => {
          const column = columns[stage];
          return (
            <section
              key={stage}
              aria-labelledby={`column-${stage}`}
              className="w-72 shrink-0 snap-start space-y-3 rounded-xl bg-neutral-50 p-3 dark:bg-slate-950"
            >
              <h2 id={`column-${stage}`} className="text-sm font-semibold">
                {label}
                {column.status === "ok" && (
                  <span className="ml-1 font-normal text-neutral-600 dark:text-slate-400">({column.total})</span>
                )}
              </h2>
              <ColumnBoundary label={label}>
                {column.status === "loading" && <p className="text-sm">Loading…</p>}
                {column.status === "error" && column.failure && (
                  <div className="space-y-2">
                    <p role="alert" className="text-sm text-red-700 dark:text-red-400">
                      {failureText(column.failure)}
                    </p>
                    <button
                      type="button"
                      onClick={() => void loadColumn(stage, column.pages)}
                      className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-primary"
                    >
                      <RefreshCw className="h-4 w-4" aria-hidden />
                      Retry
                    </button>
                  </div>
                )}
                {column.status === "ok" && column.leads.length === 0 && (
                  <p className="text-sm text-neutral-600 dark:text-slate-400">No leads at this stage.</p>
                )}
                {column.status === "ok" &&
                  column.leads.map((lead) => (
                    <LeadCard key={lead.id} lead={lead} reloads={reloads} onMove={onMove} onReload={reloadAll} />
                  ))}
                {column.status === "ok" && column.leads.length > 0 && (
                  <p className="text-xs text-neutral-600 dark:text-slate-400">
                    Showing {column.leads.length} of {column.total}
                  </p>
                )}
                {column.status === "ok" && column.failure && (
                  <p role="alert" className="text-xs text-red-700 dark:text-red-400">
                    {failureText(column.failure)}
                  </p>
                )}
                {column.status === "ok" && column.leads.length < column.total && (
                  <button
                    type="button"
                    disabled={column.loadingMore}
                    onClick={() => void loadMore(stage)}
                    className="inline-flex min-h-11 items-center text-sm font-medium text-primary disabled:opacity-50"
                  >
                    {column.loadingMore ? "Loading…" : "Load more"}
                  </button>
                )}
              </ColumnBoundary>
            </section>
          );
        })}
      </div>
    </SimpleDashboardPageFrame>
  );
}

type OrphanState =
  | { kind: "loading" }
  | { kind: "ok"; report: LeadOrphanReport }
  | { kind: "error"; failure: BoardFailure };

function NeedsAttention({ refresh }: { refresh: number }) {
  const [state, setState] = useState<OrphanState>({ kind: "loading" });
  const generation = useRef(0);

  /** Read the report. A newer read discards the answer of an older one. */
  const load = useCallback(async () => {
    const gen = ++generation.current;
    setState({ kind: "loading" });
    const out = await fetchOrphans();
    if (generation.current !== gen) return;
    setState(out.ok ? { kind: "ok", report: out.data } : { kind: "error", failure: out });
  }, []);

  useEffect(() => {
    void load();
  }, [load, refresh]);

  return (
    <section aria-labelledby="needs-attention" className="space-y-3 rounded-xl border border-neutral-200 p-4 dark:border-slate-700">
      <h2 id="needs-attention" className="flex items-center gap-2 text-sm font-semibold">
        <AlertTriangle className="h-4 w-4 text-amber-600" aria-hidden />
        Needs attention
      </h2>
      {state.kind === "loading" && <p className="text-sm">Checking…</p>}
      {state.kind === "error" && (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-red-700 dark:text-red-400">
            {failureText(state.failure)}
          </p>
          <button
            type="button"
            onClick={() => void load()}
            className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-primary"
          >
            <RefreshCw className="h-4 w-4" aria-hidden />
            Retry
          </button>
        </div>
      )}
      {state.kind === "ok" && orphanReportIsClear(state.report) && (
        <p className="text-sm text-neutral-600 dark:text-slate-400">
          Nothing needs attention. (A deleted client takes its leads with it, so none are left without a client.)
        </p>
      )}
      {state.kind === "ok" &&
        !orphanReportIsClear(state.report) &&
        (Object.keys(ORPHAN_COPY) as LeadOrphanKind[]).map((kind) => {
          const result = state.report.kinds[kind];
          if (result.count === 0 && !result.truncated) return null;
          return (
            <div key={kind} className="space-y-1">
              <h3 className="text-sm font-medium">{ORPHAN_COPY[kind].title}</h3>
              <p className="text-xs text-neutral-600 dark:text-slate-400">{ORPHAN_COPY[kind].detail}</p>
              {result.truncated && (
                <p className="text-xs font-medium text-amber-700 dark:text-amber-400">This list may be incomplete.</p>
              )}
              <ul className="space-y-1 text-xs">
                {groupOrphanRows(result.items).map(({ item, count }) => (
                  <li key={`${kind}-${item.leadId}-${item.inspectionId ?? ""}`}>
                    {count > 1 ? `${count} ${stageLabel(item.stage)} leads` : `${stageLabel(item.stage)} lead`},{" "}
                    <Link href={`/dashboard/clients/${encodeURIComponent(item.clientId)}`} className="text-primary underline">
                      client
                    </Link>
                    {item.inspectionId && (
                      <>
                        ,{" "}
                        <Link
                          href={`/dashboard/inspections/${encodeURIComponent(item.inspectionId)}`}
                          className="text-primary underline"
                        >
                          job
                        </Link>
                      </>
                    )}
                  </li>
                ))}
              </ul>
              <p className="text-xs text-neutral-600 dark:text-slate-400">
                Showing {result.items.length} of {result.count}
                {result.truncated ? " or more" : ""}
              </p>
            </div>
          );
        })}
    </section>
  );
}
