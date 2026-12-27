/**
 * What a claims gap analysis adds up to. One reading for a run that has just
 * finished and for one read back from the database, so both show the same
 * figures. Free of server imports: the claims analysis page uses it too.
 */

/**
 * Counts and scores by category. One that is missing was not kept when the
 * analysis was saved: it is unknown, not zero.
 */
export type ClaimMissingCounts = {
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

export type ClaimScores = {
  completeness: number;
  compliance: number;
  standardization: number;
  scopeAccuracy?: number;
  billingAccuracy?: number;
};

export type ClaimIssue = {
  category: string;
  elementName: string;
  description: string;
  severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";
  standardReference?: string;
  isBillable?: boolean;
  /** Null when the reader may not see prices. */
  estimatedCost?: number | null;
  estimatedHours?: number;
  suggestedLineItem?: string;
};

export type ClaimResult = {
  /** The file couldn't be analysed, so it has no figures of its own. */
  failed?: boolean;
  issues: ClaimIssue[];
  missingElements: ClaimMissingCounts;
  scores: ClaimScores;
  estimatedMissingRevenue?: number | null;
};

export type TopClaimIssue = ClaimIssue & {
  count: number;
  /** The billable occurrences only. Null when the reader may not see prices. */
  totalCost: number | null;
};

export type ClaimAnalysisSummary = {
  totalFiles: number;
  failedFiles: number;
  totalIssues: number;
  /** Null for a count that one of the analyses was saved without. */
  totalMissingElements: { [K in keyof ClaimMissingCounts]-?: number | null };
  /** Null for a score that no analysis has. */
  averageScores: { [K in keyof ClaimScores]-?: number | null };
  /** How many of the analysed files have each score. */
  scoredFiles: { [K in keyof ClaimScores]-?: number };
  /** Null when the reader may not see prices. */
  totalEstimatedMissingRevenue: number | null;
  topIssues: TopClaimIssue[];
};

/** The total, or null when any analysis has no figure to add. */
function totalKnown(values: Array<number | undefined>): number | null {
  return values.reduce<number | null>(
    (sum, v) => (sum === null || v === undefined ? null : sum + v),
    0,
  );
}

const known = (values: Array<number | undefined>) =>
  values.filter((v): v is number => v !== undefined);

function averageKnown(values: Array<number | undefined>): number | null {
  const figures = known(values);
  return figures.length
    ? figures.reduce((sum, v) => sum + v, 0) / figures.length
    : null;
}

export function summariseClaims(results: ClaimResult[]): ClaimAnalysisSummary {
  const analysed = results.filter((r) => !r.failed);
  const count = (key: keyof ClaimMissingCounts) =>
    totalKnown(analysed.map((r) => r.missingElements?.[key]));
  const scores = (key: keyof ClaimScores) =>
    analysed.map((r) => r.scores?.[key]);

  const topIssues = new Map<string, TopClaimIssue>();
  for (const issue of analysed.flatMap((r) => r.issues)) {
    const cost = issue.isBillable ? (issue.estimatedCost ?? 0) : 0;
    const top = topIssues.get(issue.elementName);
    if (top) {
      top.count++;
      top.totalCost = (top.totalCost ?? 0) + cost;
      top.isBillable = top.isBillable || issue.isBillable;
    } else {
      topIssues.set(issue.elementName, { ...issue, count: 1, totalCost: cost });
    }
  }

  return {
    totalFiles: results.length,
    failedFiles: results.length - analysed.length,
    totalIssues: analysed.reduce((sum, r) => sum + r.issues.length, 0),
    totalMissingElements: {
      iicrc: count("iicrc"),
      australianStandards: count("australianStandards"),
      ohs: count("ohs"),
      whs: count("whs"),
      scopeOfWorks: count("scopeOfWorks"),
      billing: count("billing"),
      documentation: count("documentation"),
      equipment: count("equipment"),
      monitoring: count("monitoring"),
    },
    averageScores: {
      completeness: averageKnown(scores("completeness")),
      compliance: averageKnown(scores("compliance")),
      standardization: averageKnown(scores("standardization")),
      scopeAccuracy: averageKnown(scores("scopeAccuracy")),
      billingAccuracy: averageKnown(scores("billingAccuracy")),
    },
    scoredFiles: {
      completeness: known(scores("completeness")).length,
      compliance: known(scores("compliance")).length,
      standardization: known(scores("standardization")).length,
      scopeAccuracy: known(scores("scopeAccuracy")).length,
      billingAccuracy: known(scores("billingAccuracy")).length,
    },
    totalEstimatedMissingRevenue: analysed.reduce(
      (sum, r) => sum + (r.estimatedMissingRevenue ?? 0),
      0,
    ),
    topIssues: [...topIssues.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 20),
  };
}

export type IssueGroup =
  | "iicrc"
  | "australian"
  | "ohs"
  | "scope"
  | "billing"
  | "docs"
  | "other";

/**
 * The group an issue belongs to. The analysis writes its category as free text
 * ("Billing", "BILLING_ITEM", "OH&S"), so this goes by what the text names.
 */
export function issueGroup(category: string | null | undefined): IssueGroup {
  const text = (category ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ");
  if (/\biicrc\b|\bs5\d\d\b/.test(text)) return "iicrc";
  if (/\bohs\b|\boh s\b|\bwhs\b|safety|height|confined|\bppe\b/.test(text)) return "ohs";
  if (/australian|\bas nzs\b|\bncc\b/.test(text)) return "australian";
  if (/scope/.test(text)) return "scope";
  if (/billing|billable/.test(text)) return "billing";
  if (/document/.test(text)) return "docs";
  if (/^\s*compliance\s*$/.test(text)) return "iicrc";
  return "other";
}
