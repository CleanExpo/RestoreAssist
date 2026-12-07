/**
 * RA-8964: the Field mode tab labels (Visit, Moisture, checklist) must reach
 * WCAG AA in both themes, active and inactive. The active label was brand-gold,
 * a dark-surface colour, on the light page.
 */
import { describe, expect, it } from "vitest";
import { readingFor, type Theme } from "@/lib/a11y/class-contrast";
import {
  FIELD_TAB_ACTIVE,
  FIELD_TAB_BADGE,
  FIELD_TAB_BASE,
  FIELD_TAB_INACTIVE,
} from "../tab-classes";

// The page root supplies the surface; mirror its classes.
const PAGE = "bg-brand-cloud dark:bg-brand-canvas text-brand-navy dark:text-white";

describe("Field mode tab contrast (RA-8964)", () => {
  const cases: [string, string[]][] = [
    ["active tab", [`${FIELD_TAB_BASE} ${FIELD_TAB_ACTIVE}`, PAGE]],
    ["inactive tab", [`${FIELD_TAB_BASE} ${FIELD_TAB_INACTIVE}`, PAGE]],
    [
      "inactive tab count badge",
      [FIELD_TAB_BADGE, `${FIELD_TAB_BASE} ${FIELD_TAB_INACTIVE}`, PAGE],
    ],
  ];
  for (const theme of ["light", "dark"] as Theme[]) {
    for (const [name, chain] of cases) {
      it(`${name} reads at AA in the ${theme} theme`, () => {
        const r = readingFor(chain, theme);
        expect(r.unresolved).toBeUndefined();
        expect(r.ratio).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
});
