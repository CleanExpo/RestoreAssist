"use client";

import { useState, useEffect, useRef } from "react";
import { OAUTH_PROVIDERS } from "@/lib/integrations/identity";
import { describeOAuthCard, type LegacyIntegrationMetadata } from "@/lib/services/integrations/display";
import { RAIcon } from "@/components/brand/RAIcon";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Loader2,
  Download,
  Users,
  Briefcase,
  ChevronRight,
} from "lucide-react";
import toast from "react-hot-toast";
import {
  readImportResult,
  type ImportMatch,
  type ImportResult,
} from "@/lib/integrations/import-result";
import { LossTypeSelect } from "./LossTypeSelect";

interface ExternalClient {
  id: string;
  externalId: string;
  name: string;
  email?: string;
  phone?: string;
  address?: string;
  contactId?: string;
}

interface ExternalJob {
  id: string;
  externalId: string;
  title: string;
  status?: string;
  clientExternalId?: string;
  address?: string;
  description?: string;
  claimId?: string;
}

interface ConnectedIntegration {
  provider: string;
  name: string;
  status: string;
}

interface ImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  onImportComplete?: () => void;
}

const PROVIDER_NAMES: Record<string, string> = {
  XERO: "Xero",
  QUICKBOOKS: "QuickBooks",
  MYOB: "MYOB",
  SERVICEM8: "ServiceM8",
  ASCORA: "Ascora",
  ZOHO: "Zoho CRM",
};

/** The most the server lists, or imports, in one request. */
const BATCH = 100;

/** The server lists in an order that holds still. People look for a name. */
const byName = <T,>(rows: T[], name: (row: T) => string) =>
  [...rows].sort((a, b) => name(a).localeCompare(name(b), "en-AU", { numeric: true }));

type Kind = "clients" | "jobs";
/** Why one was not imported, in the words shown for it. */
interface Reason {
  text: string;
  /** The customer it may be, when somebody here has the same email. */
  same?: ImportMatch & { externalId: string; rowId: string };
}

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

export default function ImportModal({
  isOpen,
  onClose,
  onImportComplete,
}: ImportModalProps) {
  const [step, setStep] = useState<"select-provider" | "select-data">(
    "select-provider",
  );
  const [connectedIntegrations, setConnectedIntegrations] = useState<
    ConnectedIntegration[]
  >([]);
  const [selectedProvider, setSelectedProvider] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<"clients" | "jobs">("clients");
  const [clients, setClients] = useState<ExternalClient[]>([]);
  const [jobs, setJobs] = useState<ExternalJob[]>([]);
  // By row: record numbers are only unique in one company.
  const [selectedClientIds, setSelectedClientIds] = useState<Set<string>>(
    new Set(),
  );
  const [selectedJobIds, setSelectedJobIds] = useState<Set<string>>(new Set());
  const [loadingIntegrations, setLoadingIntegrations] = useState(true);
  const [integrationError, setIntegrationError] = useState<string | null>(null);
  const [dataError, setDataError] = useState(false);
  const requestVersion = useRef(Symbol("initial"));
  const [loadingData, setLoadingData] = useState(false);
  const [importing, setImporting] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [totals, setTotals] = useState({ clients: 0, jobs: 0 });
  /** Where the next page goes on from. null when there is no more. */
  const [next, setNext] = useState<Record<Kind, string | null>>({
    clients: null,
    jobs: null,
  });
  const [lossType, setLossType] = useState("");
  const [reasons, setReasons] = useState<Reason[]>([]);
  /** Sent, with no clear answer yet: `clients:<id>` or `jobs:<id>`, and its name. */
  const [unanswered, setUnanswered] = useState<ReadonlyMap<string, string>>(new Map());
  /** What the lists held when they were read. null once an import changed one. */
  const versions = useRef<Record<Kind, string | null>>({ clients: null, jobs: null });
  /** The connection the lists are from. Another one each time it is connected. */
  const connection = useRef<string | null>(null);
  /** Where the lists went on from already. */
  const usedCursors = useRef<Record<Kind, Set<string>>>({ clients: new Set(), jobs: new Set() });
  /** The import this window is waiting for. A closed window waits for none. */
  const importRun = useRef(Symbol("none"));

  useEffect(() => {
    setConnectedIntegrations([]);
    if (isOpen) {
      void fetchConnectedIntegrations();
      setStep("select-provider");
      setSelectedProvider(null);
      setClients([]);
      setJobs([]);
      setSelectedClientIds(new Set());
      setSelectedJobIds(new Set());
      setReasons([]);
      setUnanswered(new Map());
      setLossType("");
      setImporting(false);
    }
    return () => {
      requestVersion.current = Symbol("closed");
      importRun.current = Symbol("closed");
    };
  }, [isOpen]);

  const fetchConnectedIntegrations = async () => {
    const version = Symbol("request");
    requestVersion.current = version;
    setLoadingIntegrations(true);
    setIntegrationError(null);
    setConnectedIntegrations([]);
    try {
      const response = await fetch("/api/integrations", { cache: "no-store" });
      if (!response.ok) throw new Error("Integration metadata unavailable");
      const data = await response.json();
      if (data.truncated || !Array.isArray(data.integrations)) throw new Error("Incomplete integration metadata");
      if (version !== requestVersion.current) return;
      const rows = data.integrations as LegacyIntegrationMetadata[];
      const connected: ConnectedIntegration[] = [];
      for (const provider of OAUTH_PROVIDERS) {
        const state = describeOAuthCard(rows, provider);
        if (state.status === "AMBIGUOUS") {
          setIntegrationError("Multiple workspace connections need review before importing. No connection has been selected.");
          return;
        }
        if (state.connected) connected.push({ provider, name: PROVIDER_NAMES[provider], status: state.status });
      }
      setConnectedIntegrations(connected);
    } catch {
      if (version === requestVersion.current) {
        setIntegrationError("Integration status is unavailable. Retry before importing.");
      }
    } finally {
      if (version === requestVersion.current) setLoadingIntegrations(false);
    }
  };

  const handleSelectProvider = async (provider: string) => {
    if (!connectedIntegrations.some(connection => connection.provider === provider)) return;
    setSelectedProvider(provider);
    connection.current = null;
    // Chosen for the last provider's jobs, and it cannot be changed once saved.
    setLossType("");
    setReasons([]);
    setUnanswered(new Map());
    setStep("select-data");
    await fetchData(provider);
  };

  /** One page of what is not in RestoreAssist yet. */
  const fetchPage = async (slug: string, kind: Kind, after?: string) => {
    const res = await fetch(
      `/api/integrations/oauth/${slug}/${kind}?unimported=1&limit=${BATCH}${after ? `&after=${encodeURIComponent(after)}` : ""}`,
      { cache: "no-store" },
    );
    if (!res.ok) throw new Error("Import data unavailable");
    const data = await res.json();
    const rows: unknown = data[kind];
    if (
      !Array.isArray(rows) ||
      !rows.every((row) => isText(row?.id) && isText(row?.externalId)) ||
      new Set(rows.map((row) => row.id)).size !== rows.length ||
      new Set(rows.map((row) => row.externalId)).size !== rows.length
    ) {
      throw new Error("Invalid import data");
    }
    const total: unknown = data.pagination?.total;
    const cursor: unknown = data.pagination?.next;
    if (!Number.isSafeInteger(total) || (total as number) < 0) {
      throw new Error("Invalid import data");
    }
    // One that ends before all of it was shown hides the rest.
    if (!after && !isText(cursor) && rows.length < (total as number)) {
      throw new Error("Import data is not all of it");
    }
    // A list that goes on from where it was would never end.
    const used = after ? usedCursors.current[kind] : new Set<string>();
    if (after) used.add(after);
    if (
      (data.pagination?.hasMore === true && !isText(cursor)) ||
      (isText(cursor) && used.has(cursor))
    ) {
      throw new Error("Import data does not go on");
    }
    return {
      rows,
      total: total as number,
      version: typeof data.pagination?.version === "string" ? data.pagination.version : null,
      next: isText(cursor) ? cursor : null,
      connection: typeof data.connection === "string" ? data.connection : "",
    };
  };

  /**
   * Clears what was ticked, asked and chosen when these lists are from another
   * connection than the last ones: it was about the other one's records.
   */
  const startOver = (from: string) => {
    const before = connection.current;
    connection.current = from;
    if (before === null || before === from) return;
    setSelectedClientIds(new Set());
    setSelectedJobIds(new Set());
    setReasons([]);
    setUnanswered(new Map());
    setLossType("");
    toast("It was connected again, so the lists were loaded again. Choose again what to import.");
  };

  const loadMore = async (kind: Kind) => {
    if (!selectedProvider) return;
    const version = requestVersion.current;
    const from = next[kind];
    if (!from) return;
    const add = <T extends { id: string; externalId: string }>(rows: T[], more: T[]) => {
      const known = new Set(rows.map((row) => row.id));
      const numbers = new Map(rows.map((row) => [row.externalId, row.id]));
      // What is ticked is sent by its number, so that is one row's only.
      if (more.some((row) => (numbers.get(row.externalId) ?? row.id) !== row.id)) {
        throw new Error("Invalid import data");
      }
      return [...rows, ...more.filter((row) => !known.has(row.id))];
    };
    const onlyShown = (rows: Array<{ id: string }>) => (now: Set<string>) =>
      new Set(rows.map((row) => row.id).filter((id) => now.has(id)));
    setLoadingMore(true);
    try {
      const page = await fetchPage(selectedProvider.toLowerCase(), kind, from);
      const { rows } = page;
      // Nothing changed since the first page, so the most it said is how many.
      const total = Math.max(page.total, totals[kind]);
      if (version !== requestVersion.current) return;
      if (page.connection !== connection.current) {
        await fetchData(selectedProvider);
        return;
      }
      if (page.version !== versions.current[kind]) {
        // Somebody imported or synced meanwhile, so the rows above may be in.
        // After an import here nobody can tell what else changed.
        const first = await fetchPage(selectedProvider.toLowerCase(), kind);
        if (version !== requestVersion.current) return;
        if (first.connection !== connection.current) {
          await fetchData(selectedProvider);
          return;
        }
        // Only with its rows, or the next page would be added to the old ones.
        versions.current[kind] = first.version;
        usedCursors.current[kind] = new Set();
        if (kind === "clients") {
          setClients(first.rows as ExternalClient[]);
          setSelectedClientIds(onlyShown(first.rows as ExternalClient[]));
        } else {
          setJobs(first.rows as ExternalJob[]);
          setSelectedJobIds(onlyShown(first.rows as ExternalJob[]));
        }
        setTotals((now) => ({ ...now, [kind]: first.total }));
        setNext((now) => ({ ...now, [kind]: first.next }));
        toast("The list changed, so it was loaded again from the start.");
        return;
      }
      const shown = add<{ id: string; externalId: string }>(kind === "clients" ? clients : jobs, rows).length;
      if (!page.next && shown < total) throw new Error("Import data is not all of it");
      if (kind === "clients") setClients((now) => add(now, rows as ExternalClient[]));
      else setJobs((now) => add(now, rows as ExternalJob[]));
      setTotals((now) => ({ ...now, [kind]: total }));
      setNext((now) => ({ ...now, [kind]: page.next }));
    } catch {
      if (version !== requestVersion.current) return;
      toast.error("The next page could not be loaded. Try again.");
    } finally {
      if (version === requestVersion.current) setLoadingMore(false);
    }
  };

  const fetchData = async (provider: string) => {
    const version = Symbol("request");
    requestVersion.current = version;
    const slug = provider.toLowerCase();
    setLoadingData(true);
    setLoadingMore(false);
    setDataError(false);
    setClients([]);
    setJobs([]);
    setNext({ clients: null, jobs: null });
    setSelectedClientIds(new Set());
    setSelectedJobIds(new Set());
    try {
      const [clientsData, jobsData] = await Promise.all([
        fetchPage(slug, "clients"),
        fetchPage(slug, "jobs"),
      ]);
      if (version !== requestVersion.current) return;
      if (clientsData.connection !== jobsData.connection) {
        throw new Error("Connected again between the two lists");
      }
      startOver(clientsData.connection);
      usedCursors.current = { clients: new Set(), jobs: new Set() };
      setClients(clientsData.rows as ExternalClient[]);
      setJobs(jobsData.rows as ExternalJob[]);
      setTotals({ clients: clientsData.total, jobs: jobsData.total });
      versions.current = { clients: clientsData.version, jobs: jobsData.version };
      setNext({ clients: clientsData.next, jobs: jobsData.next });
    } catch {
      if (version === requestVersion.current) setDataError(true);
    } finally {
      if (version === requestVersion.current) setLoadingData(false);
    }
  };

  /** `same` links one client to the customer somebody has said they are. */
  const handleImport = async (same?: Reason["same"]) => {
    if (!selectedProvider) return;

    const ticked = (rows: Array<{ id: string; externalId: string }>, chosen: Set<string>) =>
      rows.filter((row) => chosen.has(row.id)).map((row) => row.externalId);
    const clientIds = same ? [same.externalId] : ticked(clients, selectedClientIds);
    const jobIds = same ? [] : ticked(jobs, selectedJobIds);

    if (clientIds.length === 0 && jobIds.length === 0) {
      toast.error("Please select at least one item to import");
      return;
    }

    if (jobIds.length > 0 && !lossType) {
      setActiveTab("jobs");
      toast.error("Choose the type of loss for the jobs, then import them");
      return;
    }

    const slug = selectedProvider.toLowerCase();
    // What was ticked is from this one, whatever is connected by the time it is sent.
    const readFrom = connection.current ?? undefined;
    // Closed, or showing another connection, by the time the answers are in.
    const run = Symbol("import");
    importRun.current = run;
    const isCurrent = () => run === importRun.current;
    setImporting(true);
    // The other questions still wait for their own answers.
    const open = reasons.filter(({ same: asked }) =>
      asked && !clientIds.includes(asked.externalId),
    );
    setReasons(
      same ? reasons.filter((reason) => reason.same?.externalId !== same.externalId) : open,
    );
    // The rows that were ticked, for the server to check they are still those.
    const rowIds = new Map(
      (
        [
          ["clients", clients],
          ["jobs", jobs],
        ] as const
      ).flatMap(([kind, list]) =>
        list.map((row) => [`${kind}:${row.externalId}`, row.id] as const),
      ),
    );
    // The one that was compared, whatever is listed now.
    if (same) rowIds.set(`clients:${same.externalId}`, same.rowId);
    try {
      // RA-7663 — count what the server says arrived, never what was ticked.
      const importBatch = async (
        kind: Kind,
        ids: string[],
      ): Promise<ImportResult> => {
        try {
          const res = await fetch(`/api/integrations/oauth/${slug}/${kind}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              connection: readFrom,
              rows: Object.fromEntries(ids.map((id) => [id, rowIds.get(`${kind}:${id}`)])),
              ...(kind === "clients"
                ? {
                    clientIds: ids,
                    ...(same ? { sameAs: { [same.externalId]: same.proof } } : {}),
                  }
                : { jobIds: ids, jobType: lossType }),
            }),
          });
          return readImportResult(res.status, await res.json().catch(() => null), ids);
        } catch (error) {
          console.error("Error importing:", error);
          return { imported: 0, failed: 0, unknown: ids.length, problems: [] };
        }
      };
      const names = new Map([
        ...unanswered,
        ...clients.map((c) => [`clients:${c.externalId}`, c.name] as const),
        ...jobs.map((j) => [`jobs:${j.externalId}`, j.title] as const),
      ]);
      const unclear = new Map(unanswered);
      let unsent = 0;
      const importAll = async (kind: Kind, ids: string[]) => {
        const sum: ImportResult = { imported: 0, failed: 0, unknown: 0, problems: [] };
        for (let from = 0; from < ids.length; from += BATCH) {
          const batch = ids.slice(from, from + BATCH);
          // Nobody is left to see the answer, so the rest is not sent.
          if (!isCurrent()) {
            unsent += ids.length - from;
            break;
          }
          const one = await importBatch(kind, batch);
          for (const id of batch) {
            const key = `${kind}:${id}`;
            if (one.unknown > 0) unclear.set(key, names.get(key) ?? id);
            else unclear.delete(key);
          }
          sum.imported += one.imported;
          sum.failed += one.failed;
          sum.unknown += one.unknown;
          sum.problems.push(...one.problems);
        }
        return sum;
      };

      // Clients first, so each job finds the client it belongs to.
      const clientResult = await importAll("clients", clientIds);
      const jobResult = await importAll("jobs", jobIds);
      const totalImported = clientResult.imported + jobResult.imported;
      const totalFailed = clientResult.failed + jobResult.failed;
      const totalUnknown = clientResult.unknown + jobResult.unknown;

      if (totalImported > 0 || totalUnknown > 0) onImportComplete?.();

      if (totalFailed > 0 || totalUnknown > 0 || unsent > 0) {
        const parts = [
          totalFailed > 0 ? `${totalFailed} could not be imported.` : "",
          totalUnknown > 0
            ? `No clear answer came back for ${totalUnknown}, so they may be in already or still on their way. Importing them again is safe: nothing is made twice.`
            : "",
          unsent > 0 ? `The window was closed, so ${unsent} were not sent.` : "",
          `Imported ${clientResult.imported} clients and ${jobResult.imported} jobs.`,
        ];
        toast.error(parts.filter(Boolean).join(" "), { duration: 10_000 });
        if (!isCurrent()) return;
        const explain = (kind: Kind, { problems }: ImportResult): Reason[] =>
          problems.map(({ id, error, match }) => ({
            // The name they were compared by, which may be newer than the list.
            text: id
              ? `${match?.incoming ?? names.get(`${kind}:${id}`) ?? id}: ${error}`
              : error,
            ...(match
              ? { same: { externalId: id, rowId: rowIds.get(`${kind}:${id}`) ?? "", ...match } }
              : {}),
          }));
        const explained = [...explain("clients", clientResult), ...explain("jobs", jobResult)];
        setUnanswered(unclear);
        setReasons((now) => [...now, ...explained]);
        if (!same) await fetchData(selectedProvider);
      } else {
        toast.success(
          `Successfully imported ${clientResult.imported} clients and ${jobResult.imported} jobs`,
        );
        if (!isCurrent()) return;
        if (same) {
          // What else was ticked or asked stays as it was.
          setUnanswered(unclear);
          versions.current.clients = null;
          setClients((now) => now.filter((row) => row.id !== same.rowId));
          setTotals((now) => ({ ...now, clients: Math.max(0, now.clients - 1) }));
          setSelectedClientIds((now) => {
            const left = new Set(now);
            left.delete(same.rowId);
            return left;
          });
          return;
        }
        if (unclear.size > 0 || open.length > 0) {
          // Something else here still needs an answer.
          setUnanswered(unclear);
          await fetchData(selectedProvider);
          return;
        }
        setSelectedClientIds(new Set());
        setSelectedJobIds(new Set());
        onClose();
      }
    } finally {
      if (isCurrent()) setImporting(false);
    }
  };

  const toggleClient = (id: string) => {
    if (importing) return;
    const newSelected = new Set(selectedClientIds);
    if (newSelected.has(id)) {
      newSelected.delete(id);
    } else {
      newSelected.add(id);
    }
    setSelectedClientIds(newSelected);
  };

  const toggleJob = (id: string) => {
    if (importing) return;
    const newSelected = new Set(selectedJobIds);
    if (newSelected.has(id)) {
      newSelected.delete(id);
    } else {
      newSelected.add(id);
    }
    setSelectedJobIds(newSelected);
  };

  const selectAllClients = () =>
    setSelectedClientIds(
      selectedClientIds.size === clients.length
        ? new Set()
        : new Set(clients.map((c) => c.id)),
    );

  const selectAllJobs = () =>
    setSelectedJobIds(
      selectedJobIds.size === jobs.length
        ? new Set()
        : new Set(jobs.map((j) => j.id)),
    );

  /** It ticks the rows shown, so it says when there are others. */
  const selectAllLabel = (kind: Kind, selected: number, shown: number) =>
    next[kind]
      ? `${selected === shown ? "Deselect" : "Select"} the ${shown} shown`
      : selected === shown
        ? "Deselect All"
        : "Select All";

  const shown = new Set([
    ...clients.map((client) => `clients:${client.externalId}`),
    ...jobs.map((job) => `jobs:${job.externalId}`),
  ]);
  const notListed = loadingData ? [] : [...unanswered].filter(([key]) => !shown.has(key));

  const unansweredNote = (kind: Kind, id: string) =>
    unanswered.has(`${kind}:${id}`) ? (
      <p className="text-sm text-amber-700 dark:text-amber-300">
        No clear answer yet. It may be in already.
      </p>
    ) : null;

  const moreButton = (kind: Kind, loaded: number) =>
    next[kind] ? (
      <div className="flex items-center justify-between pt-2 text-sm text-slate-500 dark:text-slate-400">
        <span>
          Showing {loaded} of {totals[kind]}
        </span>
        <Button
          variant="outline"
          disabled={loadingMore || importing}
          onClick={() => void loadMore(kind)}
        >
          {loadingMore ? "Loading..." : "Show more"}
        </Button>
      </div>
    ) : null;

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl max-h-[80vh] overflow-hidden flex flex-col">
        <DialogHeader>
          <DialogTitle>
            {step === "select-provider"
              ? "Import Data"
              : `Import from ${PROVIDER_NAMES[selectedProvider || ""] || selectedProvider}`}
          </DialogTitle>
          <DialogDescription>
            {step === "select-provider"
              ? "Select a connected integration to import data from"
              : "Select clients and jobs to import into RestoreAssist"}
          </DialogDescription>
        </DialogHeader>

        {step === "select-provider" ? (
          <div className="flex-1 overflow-y-auto min-h-[200px] p-2">
            {loadingIntegrations ? (
              <div className="flex items-center justify-center h-full">
                <Loader2 className="w-8 h-8 animate-spin text-slate-400" />
              </div>
            ) : integrationError ? (
              <div role="alert" className="space-y-3 py-8 text-sm">
                <p>{integrationError}</p>
                <Button variant="outline" onClick={() => void fetchConnectedIntegrations()}>Retry status</Button>
              </div>
            ) : connectedIntegrations.length === 0 ? (
              <div className="text-center py-8">
                <p className="text-slate-500 dark:text-slate-400 font-medium mb-2">
                  No integrations ready to import
                </p>
                <p className="text-sm text-slate-400 dark:text-slate-500">
                  Connect Xero, QuickBooks, MYOB or ServiceM8 on the
                  Integrations page, then return here to import clients and jobs.
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                {connectedIntegrations.map((integration) => (
                  <button
                    key={integration.provider}
                    onClick={() => handleSelectProvider(integration.provider)}
                    className="w-full p-4 rounded-lg border border-slate-200 dark:border-slate-700 hover:border-blue-500 dark:hover:border-blue-500 hover:bg-blue-50 dark:hover:bg-blue-900/20 transition-colors flex items-center justify-between group"
                  >
                    <div className="flex items-center gap-3">
                      <span className="text-2xl">
                        <RAIcon
                          name={
                            integration.provider === "XERO" ||
                            integration.provider === "QUICKBOOKS" ||
                            integration.provider === "MYOB"
                              ? "invoice"
                              : "report"
                          }
                          size={24}
                          decorative
                        />
                      </span>
                      <span className="font-medium text-slate-900 dark:text-white">
                        {integration.name}
                      </span>
                    </div>
                    <ChevronRight className="w-5 h-5 text-slate-400 group-hover:text-blue-500 transition-colors" />
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <>
            <div className="flex gap-2 border-b border-slate-200 dark:border-slate-700">
              <button
                onClick={() => setActiveTab("clients")}
                className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
                  activeTab === "clients"
                    ? "border-blue-500 text-blue-600 dark:text-blue-400"
                    : "border-transparent text-slate-500 hover:text-slate-700 dark:text-slate-400"
                }`}
              >
                <Users className="inline-block w-4 h-4 mr-2" />
                Clients ({totals.clients})
              </button>
              <button
                onClick={() => setActiveTab("jobs")}
                className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
                  activeTab === "jobs"
                    ? "border-blue-500 text-blue-600 dark:text-blue-400"
                    : "border-transparent text-slate-500 hover:text-slate-700 dark:text-slate-400"
                }`}
              >
                <Briefcase className="inline-block w-4 h-4 mr-2" />
                Jobs ({totals.jobs})
              </button>
            </div>

            {reasons.length + notListed.length > 0 && (
              <ul
                role="alert"
                className="max-h-32 list-disc overflow-y-auto pl-6 text-sm text-red-700 dark:text-red-300"
              >
                {reasons.map((reason, index) => (
                  <li key={index}>
                    {reason.text}
                    {reason.same && (
                      <button
                        type="button"
                        className="ml-2 underline"
                        disabled={importing}
                        onClick={() => void handleImport(reason.same)}
                      >
                        Same customer, link to {reason.same.name}
                      </button>
                    )}
                  </li>
                ))}
                {notListed.map(([key, name]) => (
                  <li key={key}>
                    {name}: no clear answer came back, and it is not on the list below. It may be in
                    already.
                  </li>
                ))}
              </ul>
            )}

            <div className="flex-1 overflow-y-auto min-h-[300px]">
              {loadingData ? (
                <div className="flex items-center justify-center h-full">
                  <Loader2 className="w-8 h-8 animate-spin text-slate-400" />
                </div>
              ) : dataError ? (
                <div role="alert" className="space-y-3 p-4 text-sm">
                  <p>Import data is unavailable. Retry before selecting items.</p>
                  <Button variant="outline" onClick={() => selectedProvider && void fetchData(selectedProvider)}>Retry data</Button>
                </div>
              ) : activeTab === "clients" ? (
                <div className="space-y-2 p-2">
                  {clients.length === 0 ? (
                    <p className="text-center text-slate-500 dark:text-slate-400 py-8">
                      No new clients to import. Try syncing first.
                    </p>
                  ) : (
                    <>
                      <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800">
                        <button
                          onClick={selectAllClients}
                          disabled={importing}
                          className="text-sm text-blue-600 hover:underline dark:text-blue-400"
                        >
                          {selectAllLabel("clients", selectedClientIds.size, clients.length)}
                        </button>
                        <span className="text-sm text-slate-500 dark:text-slate-400">
                          {selectedClientIds.size} selected
                        </span>
                      </div>
                      {byName(clients, (client) => client.name).map((client) => (
                        <div
                          key={client.id}
                          onClick={() => toggleClient(client.id)}
                          className={`p-3 rounded-lg border cursor-pointer transition-colors ${
                            selectedClientIds.has(client.id)
                              ? "border-blue-500 bg-blue-50 dark:bg-blue-900/20"
                              : "border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600"
                          }`}
                        >
                          <div className="flex items-start gap-3">
                            <Checkbox
                              checked={selectedClientIds.has(client.id)}
                              disabled={importing}
                              onCheckedChange={() =>
                                toggleClient(client.id)
                              }
                            />
                            <div className="flex-1 min-w-0">
                              <p className="font-medium text-slate-900 dark:text-white truncate">
                                {client.name}
                              </p>
                              {unansweredNote("clients", client.externalId)}
                              {client.email && (
                                <p className="text-sm text-slate-500 dark:text-slate-400 truncate">
                                  {client.email}
                                </p>
                              )}
                              {client.phone && (
                                <p className="text-sm text-slate-500 dark:text-slate-400">
                                  {client.phone}
                                </p>
                              )}
                            </div>
                          </div>
                        </div>
                      ))}
                      {moreButton("clients", clients.length)}
                    </>
                  )}
                </div>
              ) : (
                <div className="space-y-2 p-2">
                  {jobs.length === 0 ? (
                    <p className="text-center text-slate-500 dark:text-slate-400 py-8">
                      No new jobs to import. Try syncing first.
                    </p>
                  ) : (
                    <>
                      <LossTypeSelect value={lossType} onChange={setLossType} disabled={importing} />
                      <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800">
                        <button
                          onClick={selectAllJobs}
                          disabled={importing}
                          className="text-sm text-blue-600 hover:underline dark:text-blue-400"
                        >
                          {selectAllLabel("jobs", selectedJobIds.size, jobs.length)}
                        </button>
                        <span className="text-sm text-slate-500 dark:text-slate-400">
                          {selectedJobIds.size} selected
                        </span>
                      </div>
                      {byName(jobs, (job) => job.title).map((job) => (
                        <div
                          key={job.id}
                          onClick={() => toggleJob(job.id)}
                          className={`p-3 rounded-lg border cursor-pointer transition-colors ${
                            selectedJobIds.has(job.id)
                              ? "border-blue-500 bg-blue-50 dark:bg-blue-900/20"
                              : "border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600"
                          }`}
                        >
                          <div className="flex items-start gap-3">
                            <Checkbox
                              checked={selectedJobIds.has(job.id)}
                              disabled={importing}
                              onCheckedChange={() => toggleJob(job.id)}
                            />
                            <div className="flex-1 min-w-0">
                              <p className="font-medium text-slate-900 dark:text-white truncate">
                                {job.title}
                              </p>
                              {unansweredNote("jobs", job.externalId)}
                              {job.status && (
                                <p className="text-sm text-slate-500 dark:text-slate-400">
                                  Status: {job.status}
                                </p>
                              )}
                              {job.address && (
                                <p className="text-sm text-slate-500 dark:text-slate-400 truncate">
                                  {job.address}
                                </p>
                              )}
                            </div>
                          </div>
                        </div>
                      ))}
                      {moreButton("jobs", jobs.length)}
                    </>
                  )}
                </div>
              )}
            </div>
          </>
        )}

        <DialogFooter className="border-t border-slate-200 dark:border-slate-700 pt-4">
          {step === "select-data" && (
            <Button
              variant="outline"
              onClick={() => setStep("select-provider")}
              disabled={importing}
              className="mr-auto"
            >
              Back
            </Button>
          )}
          <Button variant="outline" onClick={onClose} disabled={importing}>
            Cancel
          </Button>
          {step === "select-data" && (
            <Button
              onClick={() => void handleImport()}
              disabled={
                importing || loadingData || dataError ||
                (selectedClientIds.size === 0 && selectedJobIds.size === 0)
              }
            >
              {importing ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                  Importing...
                </>
              ) : (
                <>
                  <Download className="w-4 h-4 mr-2" />
                  Import Selected
                </>
              )}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
