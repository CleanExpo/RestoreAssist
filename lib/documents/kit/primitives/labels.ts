/**
 * The only words the kit itself prints (RA-9032). Everything else a primitive
 * draws comes from the renderer. Phase 1b's text-unchanged check removes these
 * labels, and no others, as "new labels", so a label added here is the only
 * way new wording can reach a document.
 */

export const STATUS_WORDS = ["PRELIMINARY", "FINAL"] as const;
export type DocumentStatus = (typeof STATUS_WORDS)[number];

/** The ten job-flow steps (.claude/JOB-FLOW-WALK.md), as printed on the thread. */
export const JOB_STEPS = [
  "SET UP",
  "LOGGED",
  "BOOKED",
  "ON SITE",
  "CONTENTS",
  "DISPOSAL",
  "REPORT",
  "INVOICE",
  "DRYING",
  "CLOSED",
] as const;
export type JobStep = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10;

/** Captions at the two ends of the cover thread. */
export const THREAD_ENDS = { start: JOB_STEPS[0], end: JOB_STEPS[9] } as const;

/** `STEP 07 OF 10 · REPORT`: the cover thread's middle caption. */
export function threadCaption(step: JobStep): string {
  return `STEP ${String(step).padStart(2, "0")} OF 10 · ${JOB_STEPS[step - 1]}`;
}

/** Every token the kit can print, for the text-unchanged allow-list. */
export function kitLabelTokens(): string[] {
  const words = [
    ...STATUS_WORDS,
    ...JOB_STEPS,
    THREAD_ENDS.start,
    THREAD_ENDS.end,
    ...([1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as JobStep[]).map(threadCaption),
  ];
  return [...new Set(words.flatMap((w) => w.split(/\s+/)))];
}
