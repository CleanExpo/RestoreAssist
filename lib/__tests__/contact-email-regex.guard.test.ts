/**
 * RA-8960 guard: pulling an email out of free text has one owner,
 * lib/contact-email.ts. Local copies each listed their own local-part
 * characters and each left some out: one cut `name+tag@...` to `tag@...`,
 * another cut `o'brien@...` to `brien@...`. Either way a client's signing
 * request, or the client record a report links to, used a stranger's mailbox.
 *
 * The guard flags any positive character class followed by `+@` (a
 * hand-written local part) outside the allow-list below.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..", "..");
const SCAN_DIRS = ["app", "components", "lib", "hooks", "packages", "scripts"];
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "build"]);
const SELF = relative(ROOT, __filename);
const OLD_PATTERN = String.raw`[\w.-]+@`;
// A hand-written local-part class: `[...]+@` where the class is not negated.
const LOCAL_PART_CLASS = /\[(?!\^)[^\]\n]*\]\+@/;
const ALLOWED = new Set([
  // The owner.
  "lib/contact-email.ts",
  // Anchored check for the synthetic pilot accounts on one fixed domain; it
  // never pulls an address out of text a person typed.
  "packages/pilot-tester/src/client/auth.ts",
  // Checks GitHub Action pins (`actions/name@<sha>`), not an email address.
  "scripts/ci/__tests__/ready-guard.test.mjs",
]);

function sourceFiles(dir: string, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(name)) out.push(full);
  }
  return out;
}

describe("free-text email extraction has one owner (RA-8960)", () => {
  it("no source file keeps its own copy of the truncating email pattern", () => {
    const files = SCAN_DIRS.flatMap((d) => sourceFiles(join(ROOT, d)));
    expect(files.length).toBeGreaterThan(100);
    const offenders = files
      .map((f) => relative(ROOT, f))
      .filter((rel) => rel !== SELF)
      .filter((rel) =>
        readFileSync(join(ROOT, rel), "utf8").includes(OLD_PATTERN),
      );
    expect(offenders).toEqual([]);
  });

  it("no source file hand-writes its own email local-part character class", () => {
    const files = SCAN_DIRS.flatMap((d) => sourceFiles(join(ROOT, d)));
    const offenders = files
      .map((f) => relative(ROOT, f))
      .filter((rel) => rel !== SELF && !ALLOWED.has(rel))
      .filter((rel) =>
        LOCAL_PART_CLASS.test(readFileSync(join(ROOT, rel), "utf8")),
      );
    expect(offenders).toEqual([]);
  });

  it("the local-part check recognises the patterns it exists to stop", () => {
    for (const planted of [
      String.raw`text.match(/[\w.-]+@[\w.-]+\.\w+/)`,
      "s.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,})/i)",
    ]) {
      expect(LOCAL_PART_CLASS.test(planted)).toBe(true);
    }
    expect(LOCAL_PART_CLASS.test(String.raw`/^[^\s@]+@[^\s@]+$/`)).toBe(false);
  });

  it.each([
    // The authority-form route hands creation to this one owner (also used by
    // the automatic send), which resolves the signatory email.
    "lib/authority-forms/create-instance.ts",
    "app/api/reports/initial-entry/route.ts",
    "components/TechnicianInputForm.tsx",
  ])("%s takes the client email from lib/contact-email", (rel) => {
    const src = readFileSync(join(ROOT, rel), "utf8");
    expect(src).toMatch(/from "@\/lib\/contact-email"/);
  });
});
