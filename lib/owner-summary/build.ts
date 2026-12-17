/**
 * Owner evening summary (founder, 17/12/2026): a short spoken rundown of every
 * open job for the business owner — what moved today, what is stuck, and what
 * is still missing.
 *
 * Pure and deterministic. The facts come from the job records, never from a
 * model, so the summary cannot invent progress. The script is plain AU English
 * with no standards names (customer surface, RA-8844), and refers to jobs by
 * job number only, never by street address, so it is safe to play aloud.
 */

/** No activity for this many whole days counts as stuck. */
export const STUCK_AFTER_DAYS = 3;

/** Keep the spoken script near two minutes. */
export const MAX_SCRIPT_WORDS = 300;

/** At most this many jobs are named individually; the rest are counted. */
export const MAX_NAMED_JOBS = 8;

export type SummaryMissing = "moisture readings" | "photos" | "water category";

export interface SummaryJobInput {
  jobNumber: string;
  status: string;
  updatedAt: Date;
  moistureReadingCount: number;
  photoCount: number;
  classificationCount: number;
}

export interface SummaryJob {
  jobNumber: string;
  stage: string;
  movedToday: boolean;
  stuckDays: number | null;
  missing: SummaryMissing[];
}

export interface OwnerSummary {
  openJobs: number;
  movedToday: number;
  stuck: number;
  withGaps: number;
  jobs: SummaryJob[];
  script: string;
}

const STAGE_LABELS: Record<string, string> = {
  DRAFT: "being set up",
  SUBMITTED: "submitted",
  PROCESSING: "being processed",
  CLASSIFIED: "classified",
  SCOPED: "scoped",
  ESTIMATED: "estimated",
  IN_BILLING: "in billing",
};

const DAY_MS = 86_400_000;

/** Calendar date in Australia/Brisbane-style local terms, via a fixed offset. */
function localDayKey(d: Date, utcOffsetMinutes: number): string {
  return new Date(d.getTime() + utcOffsetMinutes * 60_000).toISOString().slice(0, 10);
}

function missingFor(job: SummaryJobInput): SummaryMissing[] {
  const out: SummaryMissing[] = [];
  if (job.moistureReadingCount === 0) out.push("moisture readings");
  if (job.photoCount === 0) out.push("photos");
  if (job.classificationCount === 0) out.push("water category");
  return out;
}

function joinWords(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function trimToWords(text: string, maxWords: number): string {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return text;
  return `${words.slice(0, maxWords).join(" ")}…`;
}

/**
 * Build the summary. `utcOffsetMinutes` decides what "today" means for the
 * business (600 for Brisbane); the caller supplies it so the function stays pure.
 */
export function buildOwnerSummary(
  inputs: SummaryJobInput[],
  now: Date,
  utcOffsetMinutes = 600,
): OwnerSummary {
  const todayKey = localDayKey(now, utcOffsetMinutes);
  const jobs: SummaryJob[] = inputs.map((j) => {
    const idleDays = Math.floor((now.getTime() - j.updatedAt.getTime()) / DAY_MS);
    return {
      jobNumber: j.jobNumber,
      stage: STAGE_LABELS[j.status] ?? "open",
      movedToday: localDayKey(j.updatedAt, utcOffsetMinutes) === todayKey,
      stuckDays: idleDays >= STUCK_AFTER_DAYS ? idleDays : null,
      missing: missingFor(j),
    };
  });

  // Stuck first (longest idle first), then jobs with gaps, then the rest.
  const ordered = [...jobs].sort((a, b) => {
    const s = (b.stuckDays ?? -1) - (a.stuckDays ?? -1);
    if (s !== 0) return s;
    return b.missing.length - a.missing.length;
  });

  const movedToday = jobs.filter((j) => j.movedToday).length;
  const stuck = jobs.filter((j) => j.stuckDays !== null).length;
  const withGaps = jobs.filter((j) => j.missing.length > 0).length;

  const lines: string[] = [];
  if (jobs.length === 0) {
    lines.push("Good evening. There are no open jobs tonight.");
  } else {
    lines.push(
      `Good evening. You have ${plural(jobs.length, "open job", "open jobs")}. ` +
        `${plural(movedToday, "job", "jobs")} moved today, ` +
        `${plural(stuck, "is", "are")} stuck, and ` +
        `${plural(withGaps, "has", "have")} something missing.`,
    );
    for (const j of ordered.slice(0, MAX_NAMED_JOBS)) {
      const parts: string[] = [`Job ${j.jobNumber} is ${j.stage}.`];
      if (j.stuckDays !== null) parts.push(`Nothing has happened for ${plural(j.stuckDays, "day", "days")}.`);
      else if (j.movedToday) parts.push("It moved today.");
      if (j.missing.length > 0) parts.push(`Still missing: ${joinWords(j.missing)}.`);
      lines.push(parts.join(" "));
    }
    const rest = ordered.length - MAX_NAMED_JOBS;
    if (rest > 0) lines.push(`${plural(rest, "other job is", "other jobs are")} on track.`);
  }

  return {
    openJobs: jobs.length,
    movedToday,
    stuck,
    withGaps,
    jobs: ordered,
    script: trimToWords(lines.join(" "), MAX_SCRIPT_WORDS),
  };
}
