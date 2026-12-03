import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// RA-8630. Two files name the Node version, for two readers:
// - `.nvmrc` is what GitHub Actions installs (`node-version-file: .nvmrc`).
// - `.node-version` is what the PR release gate reads to choose a local Node
//   (it reads `.node-version` and `engines.node`, not `.nvmrc`).
// When `engines.node` also allowed Node 20, the gate without `.node-version`
// kept a host's Node 20, and the PDF tests failed there
// ("Promise.withResolvers is not a function"; pdfjs-dist needs Node 22).
// If the two files ever differ, the gate tests on one Node and CI on another.
const ROOT = process.cwd();

function pinned(file: string): string {
  return readFileSync(join(ROOT, file), "utf8").trim();
}

describe("Node version pins", () => {
  it(".node-version names exactly the Node that CI installs from .nvmrc", () => {
    expect(pinned(".node-version")).toBe(pinned(".nvmrc"));
  });

  it("pins a full Node 22 version, which the PDF tests need", () => {
    expect(pinned(".node-version")).toMatch(/^22\.\d+\.\d+$/);
  });
});
