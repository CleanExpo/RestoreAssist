/**
 * Scope of works completed: numbered works with date and status, ending with
 * the completion notice step. A Done item must carry the date it was done;
 * the builder never fills a date in.
 */
import { assertNoPlaceholder } from "./placeholder-guard";

export type WorkStatus = "Done" | "Scheduled" | "Pending";

export interface WorkItemInput {
  description: string;
  date?: string;
  status: WorkStatus;
}

export interface ScopeItem extends WorkItemInput {
  number: number;
}

export const COMPLETION_NOTICE_STEP = "Completion notice sent to client";

export function buildScopeOfWorks(input: {
  works: WorkItemInput[];
  completionNoticeSentOn?: string;
}): { items: ScopeItem[] } {
  const all: WorkItemInput[] = [
    ...input.works,
    input.completionNoticeSentOn
      ? { description: COMPLETION_NOTICE_STEP, date: input.completionNoticeSentOn, status: "Done" }
      : { description: COMPLETION_NOTICE_STEP, status: "Pending" },
  ];
  const items = all.map((w, i) => {
    if (w.status === "Done" && !w.date) {
      throw new Error(`Work item "${w.description}" is Done but has no date`);
    }
    assertNoPlaceholder(`scope item ${i + 1}`, w.description);
    return { ...w, number: i + 1 };
  });
  return { items };
}
