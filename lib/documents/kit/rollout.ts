/**
 * RestoreAssist document kit — rollout switch (RA-9029, spec §9 Rollback).
 *
 * Lists the renderers that draw with the kit. A renderer not on the list keeps
 * its old output. Removing one entry is a one-line PR that restores that
 * renderer's old look; emptying the list switches the whole kit off.
 *
 * Phase 0 ships the list empty: no customer document changes until a later
 * slice converts a renderer and adds it here.
 */

export type KitDocType =
  | "report"
  | "scope"
  | "estimate"
  | "invoice"
  | "authority-form"
  | "portal-report"
  | "certificate";

export const KIT_DOC_TYPES: readonly KitDocType[] = [
  "report",
  "scope",
  "estimate",
  "invoice",
  "authority-form",
  "portal-report",
  "certificate",
];

/** Renderers converted to the kit. Edit only by adding or removing one entry. */
export const CONVERTED_RENDERERS: ReadonlySet<KitDocType> = new Set<KitDocType>([]);

/** True when this document type should be drawn with the kit. */
export function usesKit(docType: KitDocType): boolean {
  return CONVERTED_RENDERERS.has(docType);
}
