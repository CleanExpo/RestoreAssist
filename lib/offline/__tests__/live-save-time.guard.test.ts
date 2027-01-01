/**
 * RA-9362 - a reading saved live can be held up by weak signal and arrive after
 * a newer one. Every screen that saves one must send the time Save was pressed.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const SAVES = /`\/api\/inspections\/\$\{[^}]+\}\/(?:moisture|environmental)`/g;

const withoutComments = (code: string) =>
  code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$|\s\/\/ .*$/gm, "");

it("every screen that saves a reading sends when it was taken", () => {
  const files = execFileSync("git", ["ls-files", "-z", "--", "app/**/*.tsx", "components/**/*.tsx"], {
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => file && !file.includes("__tests__"));
  const savers = files
    .map((file) => ({ file, code: withoutComments(readFileSync(file, "utf8")) }))
    .map(({ file, code }) => ({
      file,
      saves: code.match(SAVES)?.length ?? 0,
      timed: code.match(/\bheaders: \{[^}]*\.\.\.takenAtHeader\(/g)?.length ?? 0,
    }))
    .filter(({ saves }) => saves > 0);
  expect(savers.length).toBeGreaterThanOrEqual(4);
  expect(savers.filter(({ saves, timed }) => timed < saves)).toEqual([]);
});
