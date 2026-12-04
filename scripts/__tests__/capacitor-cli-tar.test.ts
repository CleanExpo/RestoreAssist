import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

// RA-8849. `overrides.tar` in package.json forces tar 8 on @capacitor/cli, which
// declares `tar@^7`. The CLI unpacks its Android and iOS templates with
// `require("tar").extract` during `cap add`, `cap sync` and `cap migrate`.
// This runs that code on every template the CLI ships and compares the result
// with what the system `tar` unpacks from the same archive.
const requireFromRepo = createRequire(join(process.cwd(), "package.json"));
const cliRoot = dirname(requireFromRepo.resolve("@capacitor/cli/package.json"));
const requireFromCli = createRequire(join(cliRoot, "package.json"));
const { extractTemplate } = requireFromCli("./dist/util/template.js") as {
  extractTemplate: (archive: string, directory: string) => Promise<void>;
};

const assets = join(cliRoot, "assets");
const archives = readdirSync(assets).filter((name) => name.endsWith(".tar.gz"));
const scratch = mkdtempSync(join(tmpdir(), "capacitor-cli-tar-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function files(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .sort();
}

/** Every way `actual` differs from `expected`: names, bytes, executable bit. */
function differences(expected: string, actual: string): string[] {
  const want = files(expected);
  const got = files(actual);
  const found = [
    ...want.filter((name) => !got.includes(name)).map((n) => `missing ${n}`),
    ...got.filter((name) => !want.includes(name)).map((n) => `extra ${n}`),
  ];
  for (const name of want.filter((n) => got.includes(n))) {
    const a = join(expected, name);
    const b = join(actual, name);
    if (!readFileSync(a).equals(readFileSync(b))) found.push(`bytes ${name}`);
    if ((statSync(a).mode & 0o111) !== (statSync(b).mode & 0o111))
      found.push(`mode ${name}`);
  }
  return found;
}

function systemExtract(archive: string): string {
  const directory = mkdtempSync(join(scratch, "system-"));
  execFileSync("tar", ["-xzf", archive, "-C", directory]);
  return directory;
}

describe("@capacitor/cli on the overridden tar", () => {
  it("loads the tar version the override installs", () => {
    const override = (
      JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as {
        overrides: { tar: string };
      }
    ).overrides.tar;
    const loaded = (requireFromCli("tar/package.json") as { version: string })
      .version;
    expect(loaded).toBe(override);
  });

  it("ships the Android and iOS templates this test unpacks", () => {
    expect(archives).toEqual(
      expect.arrayContaining([
        "android-template.tar.gz",
        "capacitor-cordova-android-plugins.tar.gz",
        "capacitor-cordova-ios-plugins.tar.gz",
        "ios-spm-template.tar.gz",
      ]),
    );
  });

  it.each(archives)("unpacks %s the same as the system tar", async (name) => {
    const archive = join(assets, name);
    const expected = systemExtract(archive);
    const actual = mkdtempSync(join(scratch, "cli-"));

    await extractTemplate(archive, actual);

    expect(files(expected).length).toBeGreaterThan(0);
    expect(differences(expected, actual)).toEqual([]);
  });

  it("reports a difference when an unpacked file is missing", async () => {
    const archive = join(assets, "android-template.tar.gz");
    const expected = systemExtract(archive);
    const actual = mkdtempSync(join(scratch, "cli-"));
    await extractTemplate(archive, actual);
    rmSync(join(actual, files(actual)[0]));

    expect(differences(expected, actual)).toEqual([
      `missing ${files(expected)[0]}`,
    ]);
  });

  it("rejects a truncated archive instead of unpacking part of it", async () => {
    const whole = readFileSync(join(assets, "android-template.tar.gz"));
    const truncated = join(scratch, "truncated.tar.gz");
    writeFileSync(truncated, whole.subarray(0, Math.floor(whole.length / 2)));

    await expect(
      extractTemplate(truncated, mkdtempSync(join(scratch, "cli-"))),
    ).rejects.toThrow();
  });
});
