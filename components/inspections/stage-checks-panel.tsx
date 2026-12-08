"use client";

/**
 * RA-9007: advisory standards checks for the current workflow step.
 *
 * Shown under the step guidance on the capture page. Advisory only: it has
 * no checkboxes and feeds nothing that blocks completing a step or
 * submitting the job. The citations arrive already worded for the job's
 * country (see buildStepStandardsGuide in lib/evidence/workflow-definitions).
 */

import { BookOpen } from "lucide-react";
import type { StepStandardsGuide } from "@/lib/evidence/workflow-definitions";

interface StageChecksPanelProps {
  guide: Pick<StepStandardsGuide, "citations" | "checks"> | null | undefined;
}

export function StageChecksPanel({ guide }: StageChecksPanelProps) {
  if (!guide || (guide.checks.length === 0 && guide.citations.length === 0)) {
    return null;
  }

  return (
    <section
      aria-labelledby="stage-checks-heading"
      className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-5 mb-6"
    >
      <div className="flex items-center gap-2 mb-1">
        <BookOpen className="h-4 w-4 text-slate-500" aria-hidden="true" />
        <h3
          id="stage-checks-heading"
          className="text-sm font-semibold text-slate-900 dark:text-slate-100"
        >
          Standards checks (advisory)
        </h3>
      </div>
      <p className="text-xs text-slate-500 dark:text-slate-400 mb-3">
        What the standard expects at this step. These do not block the step.
      </p>

      {guide.checks.length > 0 && (
        <ul className="space-y-3">
          {guide.checks.map((check) => (
            <li key={check.checkKey} className="text-sm">
              <p className="font-medium text-slate-800 dark:text-slate-200">
                {check.title}
              </p>
              <p className="text-slate-600 dark:text-slate-400">
                {check.detail}
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-500 mt-0.5">
                {check.citation}
              </p>
            </li>
          ))}
        </ul>
      )}

      {guide.citations.length > 0 && (
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-3">
          Step reference: {guide.citations.join("; ")}
        </p>
      )}
    </section>
  );
}
