/**
 * The words a reader sees for the building-age hazard flags on a structured
 * inspection report (`hazards.asbestosRisk`, `hazards.leadRisk`).
 *
 * One owner. The on-screen viewer (components/RestorationInspectionReportViewer)
 * and the printed text (lib/reports/structured-report-text.ts) both import
 * this file, so the screen and the package cannot word the same flag two ways.
 *
 * The flag is produced by lib/reports/build-structured-report.ts and carries
 * the year it was decided by ("PRE-2004_BUILDING"), precisely so that no
 * sentence has to hold a copy of the threshold.
 */

/**
 * Turn a hazard-era flag into prose for a reader. Unrecognised values are
 * passed through rather than guessed at.
 */
export function describeHazardEra(flag: string): string {
  const pre = /^PRE-(\d{4})_BUILDING$/.exec(flag);
  if (pre) return `pre-${pre[1]} building`;
  const post = /^POST-(\d{4})_NOT_CLEARED$/.exec(flag);
  if (post) return `built after ${post[1]}, which is not a clearance`;
  return flag;
}

/** True when the flag means the presumption applies, rather than merely not being a clearance. */
export function isPresumedHazard(flag: string | null | undefined): boolean {
  return typeof flag === "string" && /^PRE-\d{4}_BUILDING$/.test(flag);
}

/** The bare year from a hazard-era flag, for sentences that read "pre-YYYY". */
export function hazardEraYear(flag: string): string {
  const m = /^(?:PRE|POST)-(\d{4})(?:_BUILDING|_NOT_CLEARED)$/.exec(flag);
  return m ? m[1] : "the presumption year";
}

/**
 * What the lead year does NOT mean, said where the reader will see it.
 *
 * The cited guidance says a home built after its own presumption year may
 * still carry lead paint where old, industrial or marine paints were used.
 * Other Australian bodies state a later threshold again. Those divergent years
 * are deliberately NOT repeated here: they live in the requirement text of
 * lead.presumption-year.au, and a copy elsewhere goes stale unnoticed.
 */
export const LEAD_ERA_QUALIFIER =
  "a presumption year, not a clearance line: other Australian guidance sets a later threshold, and newer buildings can still carry lead paint on earlier layers or repainted joinery";

/**
 * The summary-list sentences for the asbestos and lead flags, in the order the
 * screen prints them. Empty and null flags give no sentence.
 */
export function hazardEraObservations(hazards: {
  asbestosRisk?: string | null;
  leadRisk?: string | null;
}): string[] {
  const lines: string[] = [];
  if (hazards.asbestosRisk) {
    lines.push(
      `Potential asbestos risk identified (${describeHazardEra(hazards.asbestosRisk)})`,
    );
  }
  if (hazards.leadRisk) {
    lines.push(
      isPresumedHazard(hazards.leadRisk)
        ? `Potential lead risk identified (${describeHazardEra(hazards.leadRisk)}; ${LEAD_ERA_QUALIFIER})`
        : `Lead not presumed from building age (${describeHazardEra(hazards.leadRisk)}) — test before disturbing coatings`,
    );
  }
  return lines;
}

/**
 * The sentence for a building later than the lead presumption year. A later
 * build year is not a clearance, and saying nothing would let a reader treat
 * the absence of a lead alert as one.
 */
export function leadNotPresumedSentence(flag: string): string {
  return `This structure was built after ${hazardEraYear(flag)}, so lead-based paint is not presumed from its age alone. That is not a clearance: the guidance is explicit that later buildings can carry lead paint on earlier layers or repainted joinery, so test before disturbing coatings.`;
}

/** The advice the hazard panel adds after the asbestos compliance sentence. */
export const HAZARD_PANEL_ASBESTOS_ADVICE =
  "Licensed asbestos assessor consultation recommended before any demolition or structural work.";

/** The advice the hazard panel adds after the lead compliance sentence. */
export const HAZARD_PANEL_LEAD_ADVICE =
  "Appropriate PPE and containment measures required.";
