/**
 * The three steps a new trial sees after sign-up. A sample report, when the
 * setup seed has already written one, is the job they open first.
 */

import { EXAMPLE_JOB } from "@/lib/addons/addon-guide";
import { BASIC_REPORT_PATH } from "@/lib/signup-pricing-honesty";

export type FirstReportStep = {
  title: string;
  body: string;
  href: string;
  hrefLabel: string;
};

export function firstReportSteps(sample: {
  id: string;
  title: string;
} | null): FirstReportStep[] {
  const open = sample
    ? {
        title: "Open the sample job",
        body: `${sample.title}. ${EXAMPLE_JOB}`,
        href: `/dashboard/reports/${sample.id}`,
        hrefLabel: "Open the sample",
      }
    : {
        title: "Open the job",
        body: EXAMPLE_JOB,
        href: "/dashboard/inspections/new",
        hrefLabel: "Start a job",
      };

  return [
    open,
    {
      title: "Capture the evidence",
      body: "On site, add photos and moisture readings against the room they belong to.",
      href: "/dashboard/inspections",
      hrefLabel: "Open jobs",
    },
    {
      title: "Create your first report",
      body: "Turn what you captured into a Basic report. A Basic report does not need an API key.",
      href: BASIC_REPORT_PATH,
      hrefLabel: "Create the report",
    },
  ];
}
