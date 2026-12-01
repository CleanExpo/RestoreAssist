/**
 * RA-8798: where the SWMS panel lives on the job page. One owner, so the
 * Claims page link and the panel's own id cannot drift apart.
 *
 * Plain values only: a server page and a client component both import this.
 */

export const SWMS_PANEL_ANCHOR = "swms";

/** The job page, opened at its SWMS panel. */
export function swmsPanelHref(inspectionId: string): string {
  return `/dashboard/inspections/${encodeURIComponent(inspectionId)}#${SWMS_PANEL_ANCHOR}`;
}
