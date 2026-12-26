"use client";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  AlertTriangle,
  AlertCircle,
  Info,
  CheckCircle2,
  DollarSign,
  Download,
  FileText,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  FileDown,
  Search,
  Copy,
  ChevronDown,
  FolderOpen,
  X,
  Clock,
  FileCheck,
  FileSearch,
  BookOpen,
} from "lucide-react";
import { exportClaimsCSV, exportClaimsPDF } from "@/lib/claims-export";
import { GoogleDriveFolderPicker } from "@/components/claims/GoogleDriveFolderPicker";
import {
  StandardsBadge,
} from "@/components/claims/StandardsBadge";
import { ScoreRingGroup } from "@/components/claims/ScoreRing";
import { StatCard, StatCardGrid } from "@/components/claims/StatCard";
import {
  SeverityDistributionChart,
  SeveritySummaryBar,
} from "@/components/claims/SeverityDistributionChart";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useSession } from "next-auth/react";
import { useState, useRef, useEffect, useCallback } from "react";
import toast from "react-hot-toast";
import { apiErrorMessage } from "@/lib/api-error-message";

/** Most documents analyze-batch accepts in one batch (RA-8043e). */
const MAX_DOCUMENTS_PER_BATCH = 100;

/** null: at least one analysis was saved without this figure. */
interface MissingElementsSummary {
  iicrc: number;
  australianStandards: number | null;
  ohs: number;
  whs: number | null;
  scopeOfWorks: number | null;
  billing: number;
  documentation: number;
  equipment: number | null;
  monitoring: number | null;
}

/** Adds the counts, or shows a dash when one of them was never saved. */
function countOrDash(...counts: Array<number | null | undefined>) {
  return counts.reduce<number | string>(
    (sum, n) => (typeof sum === "string" || n == null ? "—" : sum + n),
    0,
  );
}

interface ScoresSummary {
  completeness: number;
  compliance: number;
  standardization: number;
  scopeAccuracy: number | null;
  billingAccuracy: number;
}

interface GapAnalysisResult {
  fileName: string;
  fileId: string;
  issues: Array<{
    category: string;
    elementName: string;
    description: string;
    severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";
    standardReference?: string;
    isBillable?: boolean;
    estimatedCost?: number;
    estimatedHours?: number;
    suggestedLineItem?: string;
  }>;
  missingElements: {
    iicrc: number;
    australianStandards?: number;
    ohs: number;
    whs?: number;
    scopeOfWorks?: number;
    billing: number;
    documentation: number;
    equipment?: number;
    monitoring?: number;
  };
  scores: {
    completeness: number;
    compliance: number;
    standardization: number;
    scopeAccuracy?: number;
    billingAccuracy?: number;
  };
  estimatedMissingRevenue?: number;
  standardsReferenced?: string[];
  complianceGaps?: string[];
  reportStructure?: {
    sections: string[];
    missingSections: string[];
    sectionOrder: string[];
    flowIssues: string[];
  };
  technicianPattern?: {
    reportingStyle: string;
    commonOmissions: string[];
    strengths: string[];
    standardizationLevel: "LOW" | "MEDIUM" | "HIGH";
  };
}

interface AnalysisSummary {
  totalFiles: number;
  totalIssues: number;
  totalMissingElements: {
    iicrc: number;
    ohs: number;
    billing: number;
    documentation: number;
  };
  averageScores: {
    completeness: number;
    compliance: number;
    standardization: number;
  };
  totalEstimatedMissingRevenue: number;
  topIssues: Array<{
    category: string;
    elementName: string;
    description: string;
    severity: string;
    count: number;
    totalCost: number;
    isBillable?: boolean;
  }>;
}

interface DriveFile {
  id: string;
  name: string;
  size?: string;
  mimeType: string;
}

export default function ClaimsAnalysisPage() {
  const { data: _session } = useSession();
  const [folderId, setFolderId] = useState("");
  const [folderName, setFolderName] = useState("");
  const [files, setFiles] = useState<DriveFile[]>([]);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [permissionError, setPermissionError] = useState<{
    message: string;
    serviceAccountEmail?: string;
    instructions?: string[];
  } | null>(null);
  const [maxDocuments, setMaxDocuments] = useState<string>("");
  const documentCap = Math.min(files.length, MAX_DOCUMENTS_PER_BATCH);
  const [analysisResults, setAnalysisResults] = useState<GapAnalysisResult[]>(
    [],
  );
  const [summary, setSummary] = useState<AnalysisSummary | null>(null);
  const [processing, setProcessing] = useState(false);
  const [selectedDocument, setSelectedDocument] =
    useState<GapAnalysisResult | null>(null);
  const [viewMode, setViewMode] = useState<"list" | "detail">("list");
  const [showFolderPicker, setShowFolderPicker] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{
    total: number;
    completed: number;
    currentFile: string;
    fileStatuses: Array<{
      name: string;
      status: "pending" | "processing" | "done" | "failed";
      error?: string;
    }>;
  } | null>(null);
  const [elapsedTime, setElapsedTime] = useState(0);
  const [showNewAnalysisForm, setShowNewAnalysisForm] = useState(false);
  const [loadingLatest, setLoadingLatest] = useState(true);
  const [latestLoadError, setLatestLoadError] = useState<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const timerRef = useRef<NodeJS.Timeout | null>(null);

  const loadLatestAnalysis = useCallback(async () => {
    setLoadingLatest(true);
    setLatestLoadError(null);
    try {
      const res = await fetch("/api/claims/analyses/latest");
      if (res.status === 404) {
        setAnalysisResults([]);
        setSummary(null);
        setLatestLoadError(null);
        return;
      }
      if (!res.ok) {
        setAnalysisResults([]);
        setSummary(null);
        setLatestLoadError("Failed to load latest analysis");
        return;
      }
      const data = await res.json();
      if (data.results?.length && data.summary) {
        setAnalysisResults(data.results);
        setSummary(data.summary);
      } else {
        setAnalysisResults([]);
        setSummary(null);
      }
      setLatestLoadError(null);
    } catch {
      setAnalysisResults([]);
      setSummary(null);
      setLatestLoadError("Failed to load latest analysis");
    } finally {
      setLoadingLatest(false);
    }
  }, []);

  // Load latest saved analysis on mount so dashboard shows previous results
  useEffect(() => {
    void loadLatestAnalysis();
  }, [loadLatestAnalysis]);

  // Elapsed time counter during processing
  useEffect(() => {
    if (processing) {
      setElapsedTime(0);
      timerRef.current = setInterval(() => {
        setElapsedTime((prev) => prev + 1);
      }, 1000);
    } else {
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    }
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [processing]);

  const formatElapsed = (seconds: number) => {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return m > 0 ? `${m}m ${s}s` : `${s}s`;
  };

  const cancelAnalysis = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setProcessing(false);
    setBatchProgress(null);
    toast("Analysis cancelled");
  }, []);

  const fetchFiles = async (overrideFolderId?: string) => {
    const targetFolderId = String(overrideFolderId || folderId || "").trim();
    if (!targetFolderId) {
      toast.error("Please enter a Google Drive folder ID first");
      return;
    }

    setLoadingFiles(true);
    setFiles([]);
    setPermissionError(null);
    try {
      const response = await fetch("/api/claims/list-files", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          folderId: targetFolderId,
        }),
      });

      const data = await response.json();

      if (response.ok) {
        if (data.files && data.files.length > 0) {
          setFiles(data.files);
          toast.success(
            `Found ${data.files.length} PDF file(s) ready for analysis`,
          );
        } else {
          toast.error("No PDF files found in this folder");
          setFiles([]);
        }
      } else {
        // Show detailed error message
        const errorMsg = data.error || "Failed to fetch files";
        const details = data.details || "";
        const serviceAccountEmail = data.serviceAccountEmail;

        if (response.status === 403 && serviceAccountEmail) {
          // Permission error - show detailed instructions in alert
          setPermissionError({
            message: errorMsg,
            serviceAccountEmail,
            instructions: data.instructions,
          });
          toast.error("Permission denied. See instructions below.", {
            duration: 5000,
          });
        } else {
          toast.error(details ? `${errorMsg}: ${details}` : errorMsg, {
            duration: 5000,
          });
        }
        setFiles([]);
      }
    } catch (error: any) {
      toast.error(error.message || "Failed to fetch files");
      setFiles([]);
    } finally {
      setLoadingFiles(false);
    }
  };

  const startAnalysis = async () => {
    const trimmedFolderId = String(folderId || "").trim();
    if (!trimmedFolderId) {
      toast.error("Please enter a Google Drive folder ID");
      return;
    }

    if (files.length === 0) {
      toast.error("Please load files first");
      return;
    }

    const maxDocs = Math.min(
      maxDocuments ? parseInt(maxDocuments) : documentCap,
      documentCap,
    );
    if (!(maxDocs > 0)) {
      toast.error(`Please enter a valid number between 1 and ${documentCap}`);
      return;
    }

    setProcessing(true);
    setAnalysisResults([]);
    setSummary(null);
    setBatchProgress(null);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const response = await fetch("/api/claims/analyze-batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          folderId: trimmedFolderId,
          maxDocuments: maxDocs,
          stream: true,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        // apiError responses carry { error: { code, message } }.
        const apiMessage =
          typeof errData.error === "string"
            ? errData.error
            : errData.error?.message;
        throw new Error(apiMessage || "Failed to perform analysis");
      }

      const reader = response.body?.getReader();
      if (!reader) throw new Error("Streaming not supported");

      const decoder = new TextDecoder();
      let buffer = "";
      let streamFailed = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || ""; // keep incomplete line in buffer

        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const event = JSON.parse(line);

            if (event.type === "start") {
              setBatchProgress({
                total: event.total,
                completed: 0,
                currentFile: "",
                fileStatuses: Array.from({ length: event.total }, (_, i) => ({
                  name: files[i]?.name || `File ${i + 1}`,
                  status: "pending" as const,
                })),
              });
            } else if (event.type === "progress") {
              setBatchProgress((prev) => {
                if (!prev) return prev;
                const updated = {
                  ...prev,
                  fileStatuses: [...prev.fileStatuses],
                };
                if (event.status === "processing") {
                  updated.currentFile = event.file;
                  updated.fileStatuses[event.index] = {
                    name: event.file,
                    status: "processing",
                  };
                } else if (event.status === "done") {
                  updated.completed = prev.completed + 1;
                  updated.fileStatuses[event.index] = {
                    name: event.file,
                    status: "done",
                  };
                } else if (event.status === "failed") {
                  updated.completed = prev.completed + 1;
                  updated.fileStatuses[event.index] = {
                    name: event.file,
                    status: "failed",
                    error: apiErrorMessage(event.error) ?? undefined,
                  };
                }
                return updated;
              });
            } else if (event.type === "complete") {
              setAnalysisResults(event.results || []);
              setSummary(event.summary || null);
              setShowNewAnalysisForm(false);
              toast.success(
                `Analysis completed! Processed ${event.results?.length || 0} file(s)`,
              );
            } else if (event.type === "error") {
              toast.error(event.error || "Failed to perform analysis");
              streamFailed = true;
              break;
            }
          } catch {
            // skip malformed JSON lines
          }
        }
        // The error event is terminal: stop reading so a later transport
        // failure cannot report a second error.
        if (streamFailed) {
          await reader.cancel().catch(() => undefined);
          break;
        }
      }
    } catch (error: any) {
      if (error.name === "AbortError") return; // cancelled by user
      toast.error(error.message || "Failed to perform analysis");
    } finally {
      setProcessing(false);
      abortControllerRef.current = null;
    }
  };

  const _getStatusColor = (status: string) => {
    switch (status) {
      case "COMPLETED":
        return "bg-green-500";
      case "PROCESSING":
        return "bg-blue-500";
      case "FAILED":
        return "bg-red-500";
      case "PARTIAL":
        return "bg-yellow-500";
      default:
        return "bg-slate-500";
    }
  };

  const getSeverityColor = (severity: string) => {
    switch (severity) {
      case "CRITICAL":
        return "bg-destructive-subtle text-destructive-subtle-foreground border border-destructive-subtle-foreground/30";
      case "HIGH":
        return "bg-orange-100 text-orange-800 dark:bg-orange-900/30 dark:text-orange-400 border border-orange-200 dark:border-orange-800";
      case "MEDIUM":
        return "bg-warning-subtle text-warning-subtle-foreground border border-warning-subtle-foreground/30";
      case "LOW":
        return "bg-info-subtle text-info-subtle-foreground border border-info-subtle-foreground/30";
      default:
        return "bg-slate-100 text-slate-800 dark:bg-slate-900/30 dark:text-slate-400";
    }
  };

  const getSeverityIcon = (severity: string) => {
    switch (severity) {
      case "CRITICAL":
        return <AlertTriangle className="h-3 w-3" />;
      case "HIGH":
        return <AlertCircle className="h-3 w-3" />;
      case "MEDIUM":
        return <Info className="h-3 w-3" />;
      case "LOW":
        return <CheckCircle2 className="h-3 w-3" />;
      default:
        return null;
    }
  };

  const _getScoreColor = (score: number) => {
    if (score >= 80) return "text-success";
    if (score >= 60) return "text-yellow-600 dark:text-yellow-400";
    return "text-destructive";
  };

  const _resetAnalysis = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setAnalysisResults([]);
    setSummary(null);
    setSelectedDocument(null);
    setViewMode("list");
    setBatchProgress(null);
    setProcessing(false);
    setShowNewAnalysisForm(true);
  };

  return (
    <div className="space-y-6 w-full">
      <header className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold text-foreground flex items-center gap-2">
            <FileSearch className="h-6 w-6 text-brand-harbour-500 shrink-0" aria-hidden />
            Claims Analysis
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Gap analysis and revenue recovery insights from claim reports.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!showNewAnalysisForm && summary ? (
            <span className="rounded-full border border-border px-2.5 py-1 text-xs text-muted-foreground tabular-nums">
              {summary.totalFiles} files
            </span>
          ) : null}
          <Button variant="outline" size="sm" asChild>
            <a href="/dashboard/claims-analysis/export">
              <BookOpen className="mr-2 h-4 w-4" />
              Past Analyses
            </a>
          </Button>
          {!showNewAnalysisForm && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setShowNewAnalysisForm(true)}
            >
              <RotateCcw className="mr-2 h-4 w-4" />
              New Analysis
            </Button>
          )}
          {!showNewAnalysisForm && summary && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm">
                  <FileDown className="mr-2 h-4 w-4" />
                  Export
                  <ChevronDown className="ml-1 h-3 w-3" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  onClick={() => {
                    if (summary) exportClaimsCSV(analysisResults, summary);
                  }}
                >
                  <FileText className="mr-2 h-4 w-4" />
                  Export CSV
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={async () => {
                    if (!summary) return;
                    try {
                      toast.loading("Generating PDF…", { id: "claims-pdf" });
                      await exportClaimsPDF(
                        analysisResults,
                        summary,
                        folderName,
                      );
                      toast.success("PDF downloaded", { id: "claims-pdf" });
                    } catch (e) {
                      toast.error(
                        e instanceof Error
                          ? e.message
                          : "Failed to generate PDF",
                        { id: "claims-pdf" },
                      );
                    }
                  }}
                >
                  <FileDown className="mr-2 h-4 w-4" />
                  Download PDF
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </header>

      {latestLoadError && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          <span>{latestLoadError}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void loadLatestAnalysis()}
          >
            Retry
          </Button>
        </div>
      )}

      {/* New Analysis form - only when user clicked New Analysis */}
      {showNewAnalysisForm && (
        <Card className="border-neutral-200 dark:border-slate-700/60 bg-white! dark:bg-slate-900/50!">
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <CardTitle className="text-lg">New analysis</CardTitle>
                <CardDescription className="mt-1">
                  Select a Google Drive folder of claim PDFs to analyse.
                </CardDescription>
              </div>
              {summary ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setShowNewAnalysisForm(false)}
                  disabled={processing}
                >
                  Cancel
                </Button>
              ) : null}
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            {/* Folder selection */}
            <div className="space-y-3">
              <div className="flex items-end gap-3">
                <div className="flex-1 space-y-2">
                  <Label htmlFor="folderId">Google Drive Folder</Label>
                  {folderId ? (
                    <div className="flex items-center gap-2 px-3 py-2 border rounded-md bg-muted/50">
                      <FolderOpen className="h-4 w-4 text-amber-500 shrink-0" />
                      <span className="text-sm font-medium truncate">
                        {folderName || folderId}
                      </span>
                      <button
                        onClick={() => {
                          setFolderId("");
                          setFolderName("");
                          setFiles([]);
                        }}
                        className="ml-auto text-muted-foreground hover:text-foreground"
                        disabled={processing}
                      >
                        <X className="h-4 w-4" />
                      </button>
                    </div>
                  ) : (
                    <p className="text-sm text-muted-foreground py-2">
                      No folder selected
                    </p>
                  )}
                </div>
                <Button
                  variant="outline"
                  onClick={() => setShowFolderPicker(true)}
                  disabled={processing || loadingFiles}
                  className="shrink-0"
                >
                  <FolderOpen className="h-4 w-4 mr-2" />
                  Browse Drive
                </Button>
              </div>

              {/* Manual folder ID fallback */}
              <details className="text-sm">
                <summary className="cursor-pointer text-muted-foreground hover:text-foreground transition-colors">
                  Enter folder ID manually
                </summary>
                <div className="grid grid-cols-2 gap-3 mt-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="folderId" className="text-xs">
                      Folder ID
                    </Label>
                    <Input
                      id="folderId"
                      placeholder="11xJ4jowWd2Y9xVjWgJKZjpQOTbbPKzS1"
                      value={folderId}
                      onChange={(e) => {
                        setFolderId(e.target.value);
                        setFiles([]);
                      }}
                      disabled={processing || loadingFiles}
                      className="text-sm"
                    />
                    <p className="text-xs text-muted-foreground">
                      From URL: drive.google.com/drive/folders/[ID]
                    </p>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="folderName" className="text-xs">
                      Folder Name (Optional)
                    </Label>
                    <Input
                      id="folderName"
                      placeholder="Completed Claims Q4 2024"
                      value={folderName}
                      onChange={(e) => setFolderName(e.target.value)}
                      disabled={processing || loadingFiles}
                      className="text-sm"
                    />
                  </div>
                </div>
              </details>
            </div>

            {/* Max Documents Input */}
            {files.length > 0 && (
              <div className="space-y-2">
                <Label htmlFor="maxDocuments">
                  Number of Documents to Process
                </Label>
                <Input
                  id="maxDocuments"
                  type="number"
                  min="1"
                  max={documentCap}
                  placeholder={`Max: ${documentCap}`}
                  value={maxDocuments}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (
                      val === "" ||
                      (parseInt(val) > 0 && parseInt(val) <= documentCap)
                    ) {
                      setMaxDocuments(val);
                    }
                  }}
                  disabled={processing}
                />
                <p className="text-xs text-muted-foreground">
                  Leave empty to process {documentCap} of {files.length} files
                  (at most {MAX_DOCUMENTS_PER_BATCH} per batch), or enter a
                  number (1-{documentCap}) to limit processing
                </p>
              </div>
            )}

            <div className="flex gap-2">
              <Button
                onClick={() => fetchFiles()}
                disabled={
                  loadingFiles || processing || !String(folderId || "").trim()
                }
                variant="outline"
                className="flex-1"
              >
                {loadingFiles ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Loading...
                  </>
                ) : (
                  <>
                    <Search className="mr-2 h-4 w-4" />
                    Load Files
                  </>
                )}
              </Button>
              <Button
                onClick={startAnalysis}
                disabled={
                  processing ||
                  loadingFiles ||
                  !String(folderId || "").trim() ||
                  files.length === 0
                }
                className="flex-1"
              >
                {processing ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Processing...
                  </>
                ) : (
                  <>
                    <Play className="mr-2 h-4 w-4" />
                    Start Analysis (
                    {maxDocuments
                      ? `${maxDocuments}/${files.length}`
                      : documentCap}{" "}
                    files)
                  </>
                )}
              </Button>
            </div>

            {/* Permission Error Alert */}
            {permissionError && (
              <Alert className="border-yellow-500 bg-yellow-50 dark:bg-yellow-900/20">
                <AlertTriangle className="h-4 w-4 text-yellow-600" />
                <AlertDescription className="space-y-2">
                  <div className="font-semibold text-yellow-800 dark:text-yellow-200">
                    {permissionError.message}
                  </div>
                  {permissionError.serviceAccountEmail && (
                    <div className="text-sm text-yellow-700 dark:text-yellow-300">
                      <p className="font-medium mb-2">
                        To fix this, share the Google Drive folder with the
                        service account:
                      </p>
                      <div className="bg-yellow-100 dark:bg-yellow-900/40 p-3 rounded border border-yellow-300 dark:border-yellow-700">
                        <p className="font-mono text-xs break-all mb-3">
                          {permissionError.serviceAccountEmail}
                        </p>
                        {permissionError.instructions && (
                          <ol className="list-decimal list-inside space-y-1 text-xs">
                            {permissionError.instructions.map(
                              (instruction, idx) => (
                                <li key={idx}>{instruction}</li>
                              ),
                            )}
                          </ol>
                        )}
                      </div>
                    </div>
                  )}
                </AlertDescription>
              </Alert>
            )}

            {/* Files List */}
            {files.length > 0 && (
              <div className="mt-4 space-y-2">
                <div className="flex items-center justify-between">
                  <Label className="text-sm font-semibold">
                    Files to Analyse ({files.length})
                  </Label>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => fetchFiles()}
                    disabled={loadingFiles}
                  >
                    <RefreshCw
                      className={`h-4 w-4 ${loadingFiles ? "animate-spin" : ""}`}
                    />
                  </Button>
                </div>
                <div className="border rounded-lg max-h-96 overflow-y-auto">
                  <div className="divide-y">
                    {files.map((file, index) => (
                      <div
                        key={file.id}
                        className="p-3 hover:bg-muted/50 transition-colors flex items-center justify-between"
                      >
                        <div className="flex items-center gap-3 flex-1 min-w-0">
                          <FileText className="h-5 w-5 text-muted-foreground shrink-0" />
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-medium truncate">
                              {file.name}
                            </p>
                            {file.size && (
                              <p className="text-xs text-muted-foreground">
                                {(parseInt(file.size) / 1024 / 1024).toFixed(2)}{" "}
                                MB
                              </p>
                            )}
                          </div>
                        </div>
                        <Badge variant="outline" className="ml-2 shrink-0">
                          #{index + 1}
                        </Badge>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {loadingFiles && files.length === 0 && (
              <div className="flex items-center justify-center py-8 text-muted-foreground">
                <Loader2 className="h-5 w-5 animate-spin mr-2" />
                <span>Loading files from Google Drive...</span>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Stats dashboard: loading latest, empty state, or full results */}
      {!showNewAnalysisForm &&
        loadingLatest &&
        analysisResults.length === 0 &&
        !summary && (
          <Card className="border-neutral-200 dark:border-slate-700/60 bg-white! dark:bg-slate-900/50!">
            <CardContent className="flex flex-col items-center justify-center py-16 text-center space-y-3">
              <Loader2 className="h-8 w-8 text-brand-harbour-500 animate-spin" />
              <p className="text-sm text-muted-foreground">
                Loading your latest analysis…
              </p>
            </CardContent>
          </Card>
        )}
      {!showNewAnalysisForm &&
        !loadingLatest &&
        !latestLoadError &&
        analysisResults.length === 0 &&
        !summary && (
          <div className="rounded-lg border border-neutral-200 dark:border-slate-700/60 bg-white! dark:bg-slate-900/50! p-8 sm:p-12 text-center space-y-4">
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-muted">
              <FileSearch className="h-7 w-7 text-muted-foreground" />
            </div>
            <div className="space-y-2">
              <h2 className="text-lg font-semibold text-foreground">
                No analysis yet
              </h2>
              <p className="text-sm text-muted-foreground max-w-md mx-auto">
                Run an analysis on claim reports from Google Drive to see
                compliance gaps, missing elements, and revenue recovery
                insights.
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              <Button onClick={() => setShowNewAnalysisForm(true)}>
                <Play className="mr-2 h-4 w-4" />
                New Analysis
              </Button>
              <Button variant="outline" asChild>
                <a href="/dashboard/claims-analysis/export">
                  <BookOpen className="mr-2 h-4 w-4" />
                  Past Analyses
                </a>
              </Button>
            </div>
          </div>
        )}
      {!showNewAnalysisForm && analysisResults.length > 0 && summary && (
        <Tabs defaultValue="overview" className="space-y-6">
          <TabsList className="h-auto w-full flex flex-wrap justify-start gap-1 p-1">
            <TabsTrigger value="overview">Overview</TabsTrigger>
            <TabsTrigger value="analyses">Individual analyses</TabsTrigger>
            <TabsTrigger value="issues">Top issues</TabsTrigger>
          </TabsList>

          <TabsContent value="overview" className="space-y-6">
            {/* Hero Statistics Row */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 sm:gap-6">
              {/* Score Rings */}
              <Card className="col-span-1 lg:col-span-2 border-neutral-200 dark:border-slate-700/60 bg-white! dark:bg-slate-900/50!">
                <CardHeader>
                  <CardTitle className="text-lg">Quality scores</CardTitle>
                  <CardDescription>
                    Average completeness and compliance across all analysed
                    reports
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <ScoreRingGroup
                    scores={[
                      {
                        value: summary.averageScores.completeness,
                        label: "Completeness",
                      },
                      {
                        value: summary.averageScores.compliance,
                        label: "Compliance",
                      },
                      {
                        value: summary.averageScores.standardization,
                        label: "Standardisation",
                      },
                      ...(summary.averageScores &&
                      (summary.averageScores as ScoresSummary).scopeAccuracy
                        ? [
                            {
                              value: (summary.averageScores as ScoresSummary)
                                .scopeAccuracy!,
                              label: "Scope Accuracy",
                            },
                          ]
                        : []),
                    ]}
                    size="md"
                  />
                </CardContent>
              </Card>

              {/* Severity Distribution */}
              <Card className="border-neutral-200 dark:border-slate-700/60 bg-white! dark:bg-slate-900/50!">
                <CardHeader>
                  <CardTitle className="text-lg">Issue severity</CardTitle>
                  <CardDescription>
                    Distribution of {summary.totalIssues} total issues
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex items-center justify-center py-4">
                  <SeverityDistributionChart
                    critical={analysisResults.reduce(
                      (sum, r) =>
                        sum +
                        r.issues.filter((i) => i.severity === "CRITICAL")
                          .length,
                      0,
                    )}
                    high={analysisResults.reduce(
                      (sum, r) =>
                        sum +
                        r.issues.filter((i) => i.severity === "HIGH").length,
                      0,
                    )}
                    medium={analysisResults.reduce(
                      (sum, r) =>
                        sum +
                        r.issues.filter((i) => i.severity === "MEDIUM").length,
                      0,
                    )}
                    low={analysisResults.reduce(
                      (sum, r) =>
                        sum +
                        r.issues.filter((i) => i.severity === "LOW").length,
                      0,
                    )}
                    size="md"
                    showLegend={true}
                  />
                </CardContent>
              </Card>
            </div>

            {/* Key Metrics */}
            <StatCardGrid columns={4}>
              <StatCard
                title="Files Analysed"
                value={summary.totalFiles}
                subtitle={`${summary.totalFiles} PDF reports processed`}
                icon={FileText}
                variant="info"
              />
              <StatCard
                title="Total Issues"
                value={summary.totalIssues}
                subtitle={`${(summary.totalIssues / summary.totalFiles).toFixed(1)} avg per report`}
                icon={AlertTriangle}
                variant="warning"
              />
              <StatCard
                title="Revenue Recovery"
                value={`$${summary.totalEstimatedMissingRevenue.toFixed(2)}`}
                subtitle="Estimated missing billable revenue"
                icon={DollarSign}
                variant="success"
              />
              <StatCard
                title="Standards Referenced"
                value={
                  new Set(
                    analysisResults.flatMap((r) => r.standardsReferenced || []),
                  ).size
                }
                subtitle="Unique IICRC/NCC/AS standards"
                icon={BookOpen}
                variant="default"
              />
            </StatCardGrid>

            {/* Missing Elements Breakdown */}
            <Card className="border-neutral-200 dark:border-slate-700/60 bg-white! dark:bg-slate-900/50!">
              <CardHeader>
                <CardTitle className="text-lg">
                  Missing elements by category
                </CardTitle>
                <CardDescription>
                  Gaps identified across all analysed reports
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3">
                  {[
                    {
                      label: "IICRC",
                      value: summary.totalMissingElements.iicrc || 0,
                      tone: "text-brand-harbour-600 dark:text-brand-harbour-400",
                    },
                    {
                      label: "AU Standards",
                      value:
                        countOrDash(
                          (
                            summary.totalMissingElements as MissingElementsSummary
                          ).australianStandards,
                        ),
                      tone: "text-success",
                    },
                    {
                      label: "OH&S/WHS",
                      value:
                        countOrDash(
                          summary.totalMissingElements.ohs,
                          (
                            summary.totalMissingElements as MissingElementsSummary
                          ).whs,
                        ),
                      tone: "text-destructive",
                    },
                    {
                      label: "Scope",
                      value:
                        countOrDash(
                          (
                            summary.totalMissingElements as MissingElementsSummary
                          ).scopeOfWorks,
                        ),
                      tone: "text-amber-600 dark:text-amber-400",
                    },
                    {
                      label: "Billing",
                      value: summary.totalMissingElements.billing || 0,
                      tone: "text-emerald-600 dark:text-emerald-400",
                    },
                    {
                      label: "Documentation",
                      value: summary.totalMissingElements.documentation || 0,
                      tone: "text-muted-foreground",
                    },
                    {
                      label: "Equipment",
                      value:
                        countOrDash(
                          (
                            summary.totalMissingElements as MissingElementsSummary
                          ).equipment,
                        ),
                      tone: "text-orange-600 dark:text-orange-400",
                    },
                    {
                      label: "Monitoring",
                      value:
                        countOrDash(
                          (
                            summary.totalMissingElements as MissingElementsSummary
                          ).monitoring,
                        ),
                      tone: "text-sky-600 dark:text-sky-400",
                    },
                  ].map((cell) => (
                    <div
                      key={cell.label}
                      className="rounded-lg border border-border bg-muted/30 px-3 py-3 text-center"
                    >
                      <div
                        className={`text-2xl font-semibold tabular-nums mb-1 ${cell.tone}`}
                      >
                        {cell.value}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {cell.label}
                      </div>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="analyses" className="space-y-4">
            {viewMode === "list" ? (
              <div className="space-y-3">
                {analysisResults.map((result, idx) => (
                  <Card
                    key={`${result.fileId}-${idx}`}
                    className="border-neutral-200 dark:border-slate-700/60 bg-white! dark:bg-slate-900/50! cursor-pointer transition-colors hover:border-brand-harbour-500/40"
                    onClick={() => {
                      setSelectedDocument(result);
                      setViewMode("detail");
                    }}
                  >
                    <CardHeader className="pb-3">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0">
                          <CardTitle className="text-base sm:text-lg truncate">
                            {result.fileName}
                          </CardTitle>
                          <CardDescription className="mt-1">
                            {result.issues.length} issue
                            {result.issues.length === 1 ? "" : "s"}
                            {result.estimatedMissingRevenue &&
                            result.estimatedMissingRevenue > 0
                              ? ` · $${result.estimatedMissingRevenue.toFixed(2)} recoverable`
                              : ""}
                          </CardDescription>
                        </div>
                        <Button variant="ghost" size="sm" className="shrink-0">
                          View details →
                        </Button>
                      </div>
                    </CardHeader>
                    <CardContent className="space-y-4">
                      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
                        {[
                          {
                            label: "Completeness",
                            value: `${result.scores.completeness.toFixed(0)}%`,
                          },
                          {
                            label: "Compliance",
                            value: `${result.scores.compliance.toFixed(0)}%`,
                          },
                          {
                            label: "Scope",
                            value: result.scores.scopeAccuracy
                              ? `${result.scores.scopeAccuracy.toFixed(0)}%`
                              : "—",
                          },
                          {
                            label: "Billing",
                            value: result.scores.billingAccuracy
                              ? `${result.scores.billingAccuracy.toFixed(0)}%`
                              : "—",
                          },
                          {
                            label: "Standardisation",
                            value: `${result.scores.standardization.toFixed(0)}%`,
                          },
                        ].map((score) => (
                          <div
                            key={score.label}
                            className="rounded-lg border border-border bg-muted/30 px-3 py-2"
                          >
                            <div className="text-xs text-muted-foreground">
                              {score.label}
                            </div>
                            <div className="text-lg font-semibold tabular-nums text-foreground">
                              {score.value}
                            </div>
                          </div>
                        ))}
                      </div>
                      <div className="flex flex-wrap gap-2 text-xs">
                        <span className="rounded-full border border-border px-2.5 py-1 text-muted-foreground">
                          IICRC {result.missingElements.iicrc}
                        </span>
                        <span className="rounded-full border border-border px-2.5 py-1 text-muted-foreground">
                          AU {countOrDash(result.missingElements.australianStandards)}
                        </span>
                        <span className="rounded-full border border-border px-2.5 py-1 text-muted-foreground">
                          OH&S/WHS{" "}
                          {countOrDash(
                            result.missingElements.ohs,
                            result.missingElements.whs,
                          )}
                        </span>
                        <span className="rounded-full border border-border px-2.5 py-1 text-muted-foreground">
                          Scope {countOrDash(result.missingElements.scopeOfWorks)}
                        </span>
                      </div>
                      {result.issues.length > 0 && (
                        <div className="space-y-2">
                          <h4 className="text-sm font-medium text-foreground">
                            Top issues
                          </h4>
                          <div className="space-y-1.5 max-h-40 overflow-y-auto">
                            {result.issues
                              .slice(0, 5)
                              .map((issue, issueIdx) => (
                                <div
                                  key={issueIdx}
                                  className="flex items-start gap-2 text-sm p-2.5 rounded-lg border border-border bg-muted/20"
                                >
                                  <Badge
                                    className={getSeverityColor(issue.severity)}
                                  >
                                    {issue.severity}
                                  </Badge>
                                  <div className="flex-1 min-w-0">
                                    <div className="font-medium truncate">
                                      {issue.elementName}
                                    </div>
                                    {issue.standardReference && (
                                      <div className="text-xs text-muted-foreground mt-0.5 truncate">
                                        {issue.standardReference}
                                      </div>
                                    )}
                                  </div>
                                  {issue.isBillable && issue.estimatedCost ? (
                                    <Badge
                                      variant="outline"
                                      className="text-success shrink-0"
                                    >
                                      ${issue.estimatedCost.toFixed(2)}
                                    </Badge>
                                  ) : null}
                                </div>
                              ))}
                            {result.issues.length > 5 && (
                              <p className="text-xs text-muted-foreground">
                                +{result.issues.length - 5} more issues
                              </p>
                            )}
                          </div>
                        </div>
                      )}
                    </CardContent>
                  </Card>
                ))}
              </div>
            ) : selectedDocument ? (
              <div className="space-y-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <Button
                    variant="ghost"
                    className="w-fit"
                    onClick={() => {
                      setViewMode("list");
                      setSelectedDocument(null);
                    }}
                  >
                    ← Back to list
                  </Button>
                  <h2 className="text-lg sm:text-xl font-semibold text-foreground truncate">
                    {selectedDocument.fileName}
                  </h2>
                </div>

                {/* Original Document */}
                <Card className="border-neutral-200 dark:border-slate-700/60 bg-white! dark:bg-slate-900/50!">
                  <CardHeader>
                    <CardTitle>Original Document</CardTitle>
                    <CardDescription>
                      View or download the original PDF
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    <div className="flex gap-2 mb-4">
                      <Button asChild>
                        <a
                          href={`/api/claims/document/${selectedDocument.fileId}`}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          <FileText className="mr-2 h-4 w-4" />
                          View PDF
                        </a>
                      </Button>
                      <Button variant="outline" asChild>
                        <a
                          href={`/api/claims/document/${selectedDocument.fileId}`}
                          download={selectedDocument.fileName}
                        >
                          <Download className="mr-2 h-4 w-4" />
                          Download PDF
                        </a>
                      </Button>
                    </div>
                    <div
                      className="border rounded-lg overflow-hidden"
                      style={{ height: "600px" }}
                    >
                      <iframe
                        src={`/api/claims/document/${selectedDocument.fileId}`}
                        className="w-full h-full"
                        title="PDF Viewer"
                      />
                    </div>
                  </CardContent>
                </Card>

                {/* Summary Stats Bar */}
                <Card className="border-neutral-200 dark:border-slate-700/60 bg-white! dark:bg-slate-900/50!">
                  <CardContent className="py-6">
                    <SeveritySummaryBar
                      critical={
                        selectedDocument.issues.filter(
                          (i) => i.severity === "CRITICAL",
                        ).length
                      }
                      high={
                        selectedDocument.issues.filter(
                          (i) => i.severity === "HIGH",
                        ).length
                      }
                      medium={
                        selectedDocument.issues.filter(
                          (i) => i.severity === "MEDIUM",
                        ).length
                      }
                      low={
                        selectedDocument.issues.filter(
                          (i) => i.severity === "LOW",
                        ).length
                      }
                    />
                    <div className="mt-4 pt-4 border-t flex items-center justify-between">
                      <span className="text-sm text-muted-foreground">
                        Estimated Billable Revenue
                      </span>
                      <div className="flex items-center gap-2">
                        <DollarSign className="h-5 w-5 text-success" />
                        <span className="text-xl font-bold text-success">
                          $
                          {selectedDocument.issues
                            .filter((i) => i.isBillable && i.estimatedCost)
                            .reduce((sum, i) => sum + (i.estimatedCost || 0), 0)
                            .toFixed(2)}
                        </span>
                      </div>
                    </div>
                  </CardContent>
                </Card>

                {/* Missing Elements by Category */}
                <Card className="border-neutral-200 dark:border-slate-700/60 bg-white! dark:bg-slate-900/50!">
                  <CardHeader>
                    <CardTitle>Missing Elements Analysis</CardTitle>
                    <CardDescription>
                      All missing elements identified in the gap analysis
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    <Tabs defaultValue="all" className="space-y-4">
                      <TabsList className="grid w-full grid-cols-7">
                        <TabsTrigger value="all">
                          All ({selectedDocument.issues.length})
                        </TabsTrigger>
                        <TabsTrigger value="iicrc">
                          IICRC (
                          {
                            selectedDocument.issues.filter(
                              (i) => i.category === "IICRC_COMPLIANCE",
                            ).length
                          }
                          )
                        </TabsTrigger>
                        <TabsTrigger value="australian">
                          AU (
                          {
                            selectedDocument.issues.filter(
                              (i) => i.category === "AUSTRALIAN_STANDARD",
                            ).length
                          }
                          )
                        </TabsTrigger>
                        <TabsTrigger value="ohs">
                          OH&S (
                          {
                            selectedDocument.issues.filter(
                              (i) =>
                                i.category === "OH_S_POLICY" ||
                                i.category === "WHS_REQUIREMENT",
                            ).length
                          }
                          )
                        </TabsTrigger>
                        <TabsTrigger value="scope">
                          Scope (
                          {
                            selectedDocument.issues.filter(
                              (i) => i.category === "SCOPE_OF_WORKS",
                            ).length
                          }
                          )
                        </TabsTrigger>
                        <TabsTrigger value="billing">
                          Billing (
                          {
                            selectedDocument.issues.filter(
                              (i) => i.category === "BILLING_ITEM",
                            ).length
                          }
                          )
                        </TabsTrigger>
                        <TabsTrigger value="docs">
                          Docs (
                          {
                            selectedDocument.issues.filter(
                              (i) => i.category === "DOCUMENTATION",
                            ).length
                          }
                          )
                        </TabsTrigger>
                      </TabsList>

                      <TabsContent value="all" className="space-y-4">
                        {(["CRITICAL", "HIGH", "MEDIUM", "LOW"] as const).map(
                          (severity) => {
                            const sevIssues = selectedDocument.issues.filter(
                              (i) => i.severity === severity,
                            );
                            if (sevIssues.length === 0) return null;
                            return (
                              <details
                                key={severity}
                                open={
                                  severity === "CRITICAL" || severity === "HIGH"
                                }
                              >
                                <summary
                                  className={`cursor-pointer flex items-center gap-2 px-3 py-2 rounded-lg hover:bg-muted/50 transition-colors font-medium ${getSeverityColor(severity)}`}
                                >
                                  {getSeverityIcon(severity)}
                                  <span>
                                    {severity} ({sevIssues.length})
                                  </span>
                                </summary>
                                <div className="space-y-3 mt-2 ml-1">
                                  {sevIssues.map((issue, idx) => (
                                    <Card
                                      key={idx}
                                      className="border-l-4 border-neutral-200 dark:border-slate-700/60 bg-white! dark:bg-slate-900/50!"
                                      style={{
                                        borderLeftColor:
                                          severity === "CRITICAL"
                                            ? "#ef4444"
                                            : severity === "HIGH"
                                              ? "#f97316"
                                              : severity === "MEDIUM"
                                                ? "#eab308"
                                                : "#3b82f6",
                                      }}
                                    >
                                      <CardContent className="pt-4">
                                        <div className="flex items-start justify-between gap-4">
                                          <div className="flex-1">
                                            <div className="flex items-center gap-2 mb-2">
                                              <Badge
                                                className={`${getSeverityColor(issue.severity)} flex items-center gap-1`}
                                              >
                                                {getSeverityIcon(
                                                  issue.severity,
                                                )}
                                                {issue.severity}
                                              </Badge>
                                              <Badge variant="outline">
                                                {issue.category.replace(
                                                  /_/g,
                                                  " ",
                                                )}
                                              </Badge>
                                              <button
                                                onClick={() => {
                                                  const text = `${issue.elementName}\n${issue.description || ""}\n${issue.standardReference ? `Standard: ${issue.standardReference}` : ""}`;
                                                  navigator.clipboard.writeText(
                                                    text,
                                                  );
                                                  toast.success(
                                                    "Copied to clipboard",
                                                  );
                                                }}
                                                className="ml-auto text-muted-foreground hover:text-foreground transition-colors"
                                                title="Copy element details"
                                              >
                                                <Copy className="h-3.5 w-3.5" />
                                              </button>
                                            </div>
                                            <h4 className="font-semibold text-lg mb-2">
                                              {issue.elementName}
                                            </h4>
                                            {issue.standardReference && (
                                              <div className="mb-3">
                                                <StandardsBadge
                                                  standardRef={
                                                    issue.standardReference
                                                  }
                                                  size="md"
                                                />
                                              </div>
                                            )}
                                            {issue.description && (
                                              <p className="text-sm text-slate-600 dark:text-slate-400 mb-2">
                                                {issue.description}
                                              </p>
                                            )}
                                            {issue.suggestedLineItem && (
                                              <p className="text-sm text-muted-foreground">
                                                <strong>Line Item:</strong>{" "}
                                                {issue.suggestedLineItem}
                                              </p>
                                            )}
                                            {/* Why Required section */}
                                            {issue.standardReference && (
                                              <details className="mt-3">
                                                <summary className="text-xs cursor-pointer text-muted-foreground hover:text-foreground transition-colors font-medium">
                                                  Why is this required?
                                                </summary>
                                                <div className="mt-2 p-3 rounded-md bg-muted/50 text-sm space-y-1.5">
                                                  <p>
                                                    <strong>Reference:</strong>{" "}
                                                    {issue.standardReference}
                                                  </p>
                                                  {issue.severity ===
                                                    "CRITICAL" && (
                                                    <p className="text-destructive">
                                                      Non-compliance may void
                                                      insurance claim or create
                                                      liability exposure.
                                                    </p>
                                                  )}
                                                  {issue.severity ===
                                                    "HIGH" && (
                                                    <p className="text-orange-600 dark:text-orange-400">
                                                      Required for standards
                                                      compliance. Omission risks
                                                      audit failure.
                                                    </p>
                                                  )}
                                                  {issue.severity ===
                                                    "MEDIUM" && (
                                                    <p className="text-yellow-600 dark:text-yellow-400">
                                                      Recommended per industry
                                                      standards. Improves report
                                                      quality.
                                                    </p>
                                                  )}
                                                  {issue.severity === "LOW" && (
                                                    <p className="text-blue-600 dark:text-blue-400">
                                                      Best practice
                                                      recommendation for
                                                      comprehensive
                                                      documentation.
                                                    </p>
                                                  )}
                                                </div>
                                              </details>
                                            )}
                                          </div>
                                          {issue.isBillable && (
                                            <div className="text-right shrink-0">
                                              {issue.estimatedCost && (
                                                <div className="text-2xl font-bold text-success">
                                                  $
                                                  {issue.estimatedCost.toFixed(
                                                    2,
                                                  )}
                                                </div>
                                              )}
                                              {issue.estimatedHours && (
                                                <div className="text-sm text-muted-foreground">
                                                  {issue.estimatedHours.toFixed(
                                                    1,
                                                  )}
                                                  h
                                                </div>
                                              )}
                                            </div>
                                          )}
                                        </div>
                                      </CardContent>
                                    </Card>
                                  ))}
                                </div>
                              </details>
                            );
                          },
                        )}
                      </TabsContent>

                      {[
                        "iicrc",
                        "australian",
                        "ohs",
                        "scope",
                        "billing",
                        "docs",
                      ].map((category) => (
                        <TabsContent
                          key={category}
                          value={category}
                          className="space-y-3"
                        >
                          {selectedDocument.issues
                            .filter((issue) => {
                              if (category === "iicrc")
                                return issue.category === "IICRC_COMPLIANCE";
                              if (category === "australian")
                                return issue.category === "AUSTRALIAN_STANDARD";
                              if (category === "ohs")
                                return (
                                  issue.category === "OH_S_POLICY" ||
                                  issue.category === "WHS_REQUIREMENT"
                                );
                              if (category === "scope")
                                return issue.category === "SCOPE_OF_WORKS";
                              if (category === "billing")
                                return issue.category === "BILLING_ITEM";
                              if (category === "docs")
                                return issue.category === "DOCUMENTATION";
                              return false;
                            })
                            .map((issue, idx) => (
                              <Card
                                key={idx}
                                className="border-l-4 border-neutral-200 dark:border-slate-700/60 bg-white! dark:bg-slate-900/50!"
                                style={{
                                  borderLeftColor:
                                    issue.severity === "CRITICAL"
                                      ? "#ef4444"
                                      : issue.severity === "HIGH"
                                        ? "#f97316"
                                        : issue.severity === "MEDIUM"
                                          ? "#eab308"
                                          : "#3b82f6",
                                }}
                              >
                                <CardContent className="pt-4">
                                  <div className="flex items-start justify-between gap-4">
                                    <div className="flex-1">
                                      <div className="flex items-center gap-2 mb-2">
                                        <Badge
                                          className={`${getSeverityColor(issue.severity)} flex items-center gap-1`}
                                        >
                                          {getSeverityIcon(issue.severity)}
                                          {issue.severity}
                                        </Badge>
                                        <button
                                          onClick={() => {
                                            const text = `${issue.elementName}\n${issue.description || ""}\n${issue.standardReference ? `Standard: ${issue.standardReference}` : ""}`;
                                            navigator.clipboard.writeText(text);
                                            toast.success(
                                              "Copied to clipboard",
                                            );
                                          }}
                                          className="ml-auto text-muted-foreground hover:text-foreground transition-colors"
                                          title="Copy element details"
                                        >
                                          <Copy className="h-3.5 w-3.5" />
                                        </button>
                                      </div>
                                      <h4 className="font-semibold text-lg mb-2">
                                        {issue.elementName}
                                      </h4>
                                      {issue.standardReference && (
                                        <div className="mb-3">
                                          <StandardsBadge
                                            standardRef={
                                              issue.standardReference
                                            }
                                            size="md"
                                          />
                                        </div>
                                      )}
                                      {issue.description && (
                                        <p className="text-sm text-slate-600 dark:text-slate-400 mb-2">
                                          {issue.description}
                                        </p>
                                      )}
                                      {issue.suggestedLineItem && (
                                        <p className="text-sm text-muted-foreground">
                                          <strong>Line Item:</strong>{" "}
                                          {issue.suggestedLineItem}
                                        </p>
                                      )}
                                      {issue.standardReference && (
                                        <details className="mt-3">
                                          <summary className="text-xs cursor-pointer text-muted-foreground hover:text-foreground transition-colors font-medium">
                                            Why is this required?
                                          </summary>
                                          <div className="mt-2 p-3 rounded-md bg-muted/50 text-sm space-y-1.5">
                                            <p>
                                              <strong>Reference:</strong>{" "}
                                              {issue.standardReference}
                                            </p>
                                            {issue.severity === "CRITICAL" && (
                                              <p className="text-destructive">
                                                Non-compliance may void
                                                insurance claim or create
                                                liability exposure.
                                              </p>
                                            )}
                                            {issue.severity === "HIGH" && (
                                              <p className="text-orange-600 dark:text-orange-400">
                                                Required for standards
                                                compliance. Omission risks audit
                                                failure.
                                              </p>
                                            )}
                                            {issue.severity === "MEDIUM" && (
                                              <p className="text-yellow-600 dark:text-yellow-400">
                                                Recommended per industry
                                                standards. Improves report
                                                quality.
                                              </p>
                                            )}
                                            {issue.severity === "LOW" && (
                                              <p className="text-blue-600 dark:text-blue-400">
                                                Best practice recommendation for
                                                comprehensive documentation.
                                              </p>
                                            )}
                                          </div>
                                        </details>
                                      )}
                                    </div>
                                    {issue.isBillable && (
                                      <div className="text-right shrink-0">
                                        {issue.estimatedCost && (
                                          <div className="text-2xl font-bold text-success">
                                            ${issue.estimatedCost.toFixed(2)}
                                          </div>
                                        )}
                                        {issue.estimatedHours && (
                                          <div className="text-sm text-muted-foreground">
                                            {issue.estimatedHours.toFixed(1)}h
                                          </div>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                </CardContent>
                              </Card>
                            ))}
                        </TabsContent>
                      ))}
                    </Tabs>
                  </CardContent>
                </Card>

                {/* Report Structure Analysis */}
                {selectedDocument.reportStructure && (
                  <Card className="border-neutral-200 dark:border-slate-700/60 bg-white! dark:bg-slate-900/50!">
                    <CardHeader>
                      <CardTitle>Report Structure & Flow Analysis</CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-4">
                      <div>
                        <h4 className="font-semibold mb-2">Sections Found:</h4>
                        <div className="flex flex-wrap gap-2">
                          {selectedDocument.reportStructure.sections.map(
                            (section, idx) => (
                              <Badge key={idx} variant="outline">
                                {section}
                              </Badge>
                            ),
                          )}
                        </div>
                      </div>
                      {selectedDocument.reportStructure.missingSections.length >
                        0 && (
                        <div>
                          <h4 className="font-semibold mb-2 text-destructive">
                            Missing Sections:
                          </h4>
                          <div className="flex flex-wrap gap-2">
                            {selectedDocument.reportStructure.missingSections.map(
                              (section, idx) => (
                                <Badge key={idx} variant="destructive">
                                  {section}
                                </Badge>
                              ),
                            )}
                          </div>
                        </div>
                      )}
                      {selectedDocument.reportStructure.flowIssues.length >
                        0 && (
                        <div>
                          <h4 className="font-semibold mb-2 text-yellow-600">
                            Flow Issues:
                          </h4>
                          <ul className="list-disc list-inside space-y-1">
                            {selectedDocument.reportStructure.flowIssues.map(
                              (issue, idx) => (
                                <li key={idx} className="text-sm">
                                  {issue}
                                </li>
                              ),
                            )}
                          </ul>
                        </div>
                      )}
                    </CardContent>
                  </Card>
                )}

                {/* Technician Pattern Analysis */}
                {selectedDocument.technicianPattern && (
                  <Card className="border-neutral-200 dark:border-slate-700/60 bg-white! dark:bg-slate-900/50!">
                    <CardHeader>
                      <CardTitle>Technician Pattern Analysis</CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-4">
                      <div>
                        <h4 className="font-semibold mb-2">Reporting Style:</h4>
                        <p className="text-sm">
                          {selectedDocument.technicianPattern.reportingStyle}
                        </p>
                      </div>
                      <div>
                        <h4 className="font-semibold mb-2">
                          Standardisation Level:
                        </h4>
                        <Badge
                          className={
                            selectedDocument.technicianPattern
                              .standardizationLevel === "HIGH"
                              ? "bg-green-500"
                              : selectedDocument.technicianPattern
                                    .standardizationLevel === "MEDIUM"
                                ? "bg-yellow-500"
                                : "bg-red-500"
                          }
                        >
                          {
                            selectedDocument.technicianPattern
                              .standardizationLevel
                          }
                        </Badge>
                      </div>
                      {selectedDocument.technicianPattern.strengths.length >
                        0 && (
                        <div>
                          <h4 className="font-semibold mb-2 text-success">
                            Strengths:
                          </h4>
                          <ul className="list-disc list-inside space-y-1">
                            {selectedDocument.technicianPattern.strengths.map(
                              (strength, idx) => (
                                <li key={idx} className="text-sm">
                                  {strength}
                                </li>
                              ),
                            )}
                          </ul>
                        </div>
                      )}
                      {selectedDocument.technicianPattern.commonOmissions
                        .length > 0 && (
                        <div>
                          <h4 className="font-semibold mb-2 text-destructive">
                            Common Omissions:
                          </h4>
                          <ul className="list-disc list-inside space-y-1">
                            {selectedDocument.technicianPattern.commonOmissions.map(
                              (omission, idx) => (
                                <li key={idx} className="text-sm">
                                  {omission}
                                </li>
                              ),
                            )}
                          </ul>
                        </div>
                      )}
                    </CardContent>
                  </Card>
                )}
              </div>
            ) : null}
          </TabsContent>

          <TabsContent value="issues" className="space-y-4">
            <Card className="border-neutral-200 dark:border-slate-700/60 bg-white! dark:bg-slate-900/50!">
              <CardHeader>
                <CardTitle className="text-lg">
                  Top issues across all reports
                </CardTitle>
                <CardDescription>
                  Most frequent gaps ranked by occurrence
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="space-y-2">
                  {summary.topIssues.length === 0 ? (
                    <p className="text-sm text-muted-foreground py-6 text-center">
                      No recurring issues in this analysis.
                    </p>
                  ) : (
                    summary.topIssues.map((issue, idx) => (
                      <div
                        key={`${issue.elementName}-${idx}`}
                        className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between p-3 border border-border rounded-lg bg-muted/20"
                      >
                        <div className="flex-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2 mb-1">
                            <Badge className={getSeverityColor(issue.severity)}>
                              {issue.severity}
                            </Badge>
                            <span className="font-medium text-foreground">
                              {issue.elementName}
                            </span>
                          </div>
                          <p className="text-sm text-muted-foreground">
                            {issue.description}
                          </p>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <Badge variant="outline">{issue.count}×</Badge>
                          {issue.isBillable && issue.totalCost > 0 ? (
                            <Badge className="bg-success-subtle text-success-subtle-foreground border border-success-subtle-foreground/30">
                              ${issue.totalCost.toFixed(2)}
                            </Badge>
                          ) : null}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      )}

      {processing && (
        <Card className="bg-white! dark:bg-slate-900/50! border-brand-harbour-500/40">
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <Loader2 className="h-5 w-5 animate-spin text-brand-harbour-500" />
                <CardTitle className="text-lg">Analysing claims</CardTitle>
              </div>
              <div className="flex items-center gap-3">
                <span className="flex items-center gap-1.5 text-sm text-muted-foreground">
                  <Clock className="h-4 w-4" />
                  {formatElapsed(elapsedTime)}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={cancelAnalysis}
                  className="text-destructive-subtle-foreground hover:text-destructive-subtle-foreground hover:bg-destructive-subtle dark:hover:bg-red-950/30"
                >
                  <X className="h-4 w-4 mr-1" />
                  Cancel
                </Button>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            {batchProgress && (
              <>
                {/* Progress bar */}
                <div className="space-y-2">
                  <div className="flex justify-between text-sm">
                    <span className="font-medium">
                      {batchProgress.completed} of {batchProgress.total}{" "}
                      documents processed
                    </span>
                    <span className="text-muted-foreground">
                      {batchProgress.total > 0
                        ? Math.round(
                            (batchProgress.completed / batchProgress.total) *
                              100,
                          )
                        : 0}
                      %
                    </span>
                  </div>
                  <div className="h-2.5 bg-muted rounded-full overflow-hidden">
                    <div
                      className="h-full bg-primary rounded-full transition-all duration-500 ease-out"
                      style={{
                        width: `${batchProgress.total > 0 ? (batchProgress.completed / batchProgress.total) * 100 : 0}%`,
                      }}
                    />
                  </div>
                </div>

                {/* Current file */}
                {batchProgress.currentFile && (
                  <p className="text-sm text-muted-foreground">
                    Processing:{" "}
                    <span className="font-medium text-foreground">
                      {batchProgress.currentFile}
                    </span>
                  </p>
                )}

                {/* Per-file status list */}
                <div className="max-h-48 overflow-y-auto space-y-1 border rounded-lg p-3 bg-muted/30">
                  {batchProgress.fileStatuses.map((file, idx) => (
                    <div
                      key={idx}
                      className={`flex items-center gap-2 text-sm py-1 px-2 rounded ${
                        file.status === "processing"
                          ? "bg-blue-50 dark:bg-blue-950/30"
                          : ""
                      }`}
                    >
                      {file.status === "pending" && (
                        <FileText className="h-4 w-4 text-muted-foreground" />
                      )}
                      {file.status === "processing" && (
                        <Loader2 className="h-4 w-4 animate-spin text-blue-500" />
                      )}
                      {file.status === "done" && (
                        <FileCheck className="h-4 w-4 text-success" />
                      )}
                      {file.status === "failed" && (
                        <X className="h-4 w-4 text-destructive" />
                      )}
                      <span
                        className={
                          file.status === "processing" ? "font-medium" : ""
                        }
                      >
                        {file.name}
                      </span>
                      {file.status === "failed" && file.error && (
                        <span className="text-xs text-destructive ml-auto truncate max-w-[200px]">
                          {file.error}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </>
            )}

            {!batchProgress && (
              <div className="flex flex-col items-center justify-center py-4 space-y-2">
                <Loader2 className="h-6 w-6 animate-spin text-primary" />
                <p className="text-sm text-muted-foreground">
                  Initialising analysis...
                </p>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Google Drive Folder Picker */}
      <GoogleDriveFolderPicker
        open={showFolderPicker}
        onOpenChange={setShowFolderPicker}
        onSelect={(selectedId, selectedName) => {
          setFolderId(selectedId);
          setFolderName(selectedName);
          setFiles([]);
          fetchFiles(selectedId);
        }}
      />
    </div>
  );
}
