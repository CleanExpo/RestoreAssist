/**
 * RA-8772: the security tests find the report fields by reading the types. A
 * field this reader misses is a field nobody tests, so it must read every
 * member or stop with an error.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { typeFiller } from "./export-html/fill-from-type";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "fill-from-type-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const reader = (source: string) => {
  const file = join(dir, "types.ts");
  writeFileSync(file, source);
  return typeFiller(file);
};

describe("fill-from-type (RA-8772)", () => {
  it("fills plain, quoted and numeric names under the key the program uses", () => {
    const t = reader(
      `interface Job { plain: string; "site-label"?: string; 'other label': string; 7: string }`,
    );
    expect(t.fill("Job", () => "x")).toEqual({
      plain: "x",
      "site-label": "x",
      "other label": "x",
      "7": "x",
    });
    expect(t.paths("Job")).toEqual([
      "plain",
      "site-label",
      "other label",
      "7",
    ]);
  });

  it("lists a record's key and its value as two fields, and leaves out only the kinds it is told to", () => {
    const t = reader(
      `interface Job { labels: Record<string, string>; count: number; ready: boolean }`,
    );
    expect(t.paths("Job")).toEqual(["labels{key}", "labels{value}", "count", "ready"]);
    expect(t.paths("Job", ["number", "boolean"])).toEqual(["labels{key}", "labels{value}"]);
  });

  it.each([
    ["a field the filled value does not keep", `interface Job { "__proto__"?: string }`],
    ["two fields that share a path", `interface Job { "a.b": string; a: { b: string } }`],
  ])("refuses to list %s", (_name, source) => {
    expect(() => reader(source).paths("Job")).toThrow();
  });

  it.each([
    ["a computed name", `const k = "a"; interface Job { [k]: string }`],
    ["two declarations of one interface", `interface Job { a: string } interface Job { b?: string }`],
    ["an interface that extends another", `interface Base { a: string } interface Job extends Base { b: string }`],
    ["an index signature", `interface Job { [key: string]: string }`],
    ["a type from another file", `interface Job { a: Elsewhere }`],
  ])("stops with an error on %s, and never skips it", (_name, source) => {
    expect(() => reader(source).fill("Job", () => "x")).toThrow();
  });
});
