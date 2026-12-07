/**
 * RA-8964: static guard over the technician pages. Translucent white text
 * (`text-white/40`) only makes sense on a dark surface; with no `dark:` prefix it
 * is near-invisible on the light page, which is how the moisture keypad shipped
 * unreadable. The rendered-contrast tests cover the keypad and tabs exactly; this
 * covers the rest of the technician surface cheaply, so the same kind of defect
 * cannot return on field home, job field mode, capture, photos or voice.
 *
 * Limit: it checks class strings, not rendered pixels. Dark-theme ratios of the
 * existing `dark:text-white/30` captions are not asserted here.
 */
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const FILES = [
  "app/dashboard/field/page.tsx",
  "app/dashboard/inspections/[id]/field/page.tsx",
  "app/dashboard/inspections/[id]/capture/page.tsx",
  "app/dashboard/inspections/[id]/photos/page.tsx",
  "app/dashboard/inspections/[id]/voice/page.tsx",
  "components/mobile/QuickMoistureEntry.tsx",
];

/** Class tokens that are translucent white text with no variant prefix. */
export function lightUnsafeTokens(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/(?<![\w:/-])(text-white\/\d+)(?![\w/-])/g)) {
    out.push(m[1]);
  }
  return out;
}

describe("technician pages: no light-unsafe translucent white text (RA-8964)", () => {
  for (const file of FILES) {
    it(file, () => {
      const path = join(process.cwd(), file);
      expect(existsSync(path), `${file} must exist`).toBe(true);
      expect(lightUnsafeTokens(readFileSync(path, "utf8"))).toEqual([]);
    });
  }

  it("positive control: flags the pre-fix keypad classes, ignores dark: pairs", () => {
    expect(lightUnsafeTokens('className="text-xs text-white/40 mb-1"')).toEqual([
      "text-white/40",
    ]);
    expect(
      lightUnsafeTokens('className="text-brand-slate dark:text-white/40"'),
    ).toEqual([]);
  });
});
