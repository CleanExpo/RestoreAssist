/**
 * Maps completeness inbox blocker ids to the best place on the job to fix them.
 */

export type CompletenessBlockerId =
  | "client"
  | "s500"
  | "loss_date"
  | "baseline"
  | "monitoring"
  | "photos"
  | "inspection_data"
  | "scope"
  | "costs";

const BLOCKER_META: Record<
  CompletenessBlockerId,
  { label: string; action: string }
> = {
  // RA-9200: no screen links a customer to a job that already exists, so this
  // opens the job, as date of loss does.
  client: {
    label: "Customer linked to job",
    action: "Open job",
  },
  s500: {
    label: "Water category and class",
    action: "Classify",
  },
  // RA-8337: no inspection tab has a date-of-loss field yet (that needs the
  // column in RA-8332), so this blocker opens the job rather than claiming a
  // tab that cannot fix it.
  loss_date: {
    label: "Date of loss",
    action: "Open job",
  },
  baseline: {
    label: "Baseline moisture",
    action: "Add baseline",
  },
  monitoring: {
    label: "Monitoring point",
    action: "Add reading",
  },
  photos: {
    label: "Site photos",
    action: "Add photos",
  },
  // RA-8545: report completeness sections that map onto the job.
  inspection_data: {
    label: "Inspection data",
    action: "Open job",
  },
  scope: {
    label: "Scope of works",
    action: "Add scope",
  },
  costs: {
    label: "Cost estimate",
    action: "Add costs",
  },
};

export function completenessBlockerHref(
  inspectionId: string,
  blockerId: string,
): string {
  const base = `/dashboard/inspections/${inspectionId}`;
  switch (blockerId as CompletenessBlockerId) {
    case "s500":
      return `${base}?tab=classification`;
    case "client":
    case "loss_date":
      // RA-8337, RA-9200: the insurer tab has neither a customer nor a date
      // field. Until a screen can set them, open the job itself.
      return base;
    case "baseline":
    case "monitoring":
      // RA-9200: the job page's moisture form cannot mark a reading as either.
      return `${base}/field#readings`;
    case "photos":
      return `${base}?tab=photos`;
    case "scope":
      return `${base}?tab=scope`;
    case "costs":
      return `${base}?tab=costs`;
    case "inspection_data":
    default:
      return base;
  }
}

/**
 * RA-8545: report completeness section name (lib/reports/completeness.ts) to
 * the blocker that fixes it. Sections not listed have no screen on the job
 * that clears them, so they show no fix link. "Client Information" checks the
 * report's client record (name, email, phone); no inspection tab edits that
 * record, so it is left out rather than sent to a tab that cannot fix it.
 */
const SECTION_BLOCKER: Record<string, CompletenessBlockerId> = {
  "Inspection Data": "inspection_data",
  "IICRC Classification": "s500",
  "Scope of Works": "scope",
  "Cost Estimates": "costs",
  "Site Photos": "photos",
};

/**
 * The "fix this" link for a report completeness section. Fixes live on the
 * inspection linked to the report, so this needs that inspection's id — never
 * the report id. Returns null when the report has no inspection or the
 * section has no fix screen.
 */
export function completenessSectionHref(
  sectionName: string,
  inspectionId: string | null | undefined,
): string | null {
  const blockerId = SECTION_BLOCKER[sectionName];
  if (!inspectionId || !blockerId) return null;
  return completenessBlockerHref(inspectionId, blockerId);
}

/**
 * False when no screen on the job can clear this blocker yet, so the UI
 * should show the label without a fix link: date of loss (waits on RA-8332)
 * and the customer (only the API can link one).
 */
export function completenessBlockerHasFix(blockerId: string): boolean {
  return blockerId !== "loss_date" && blockerId !== "client";
}

export function completenessBlockerLabel(blockerId: string): string {
  const meta = BLOCKER_META[blockerId as CompletenessBlockerId];
  return meta?.label ?? blockerId.replace(/_/g, " ");
}

export function completenessBlockerAction(blockerId: string): string {
  const meta = BLOCKER_META[blockerId as CompletenessBlockerId];
  return meta?.action ?? "Open job";
}
