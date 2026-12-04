/**
 * RA-8830: the PR audit fails only on advisories a PR newly adds against the
 * base branch's lockfile. Each test names the planted fault that makes it go
 * red. The advisory endpoint is replaced by a fake that records every request,
 * so nothing here touches the network.
 */

import { describe, expect, it } from "vitest";
import {
  attributeAdvisories,
  depsFromInstalls,
  diffFindings,
  evaluateFull,
  evaluatePr,
  listProdInstalls,
  parseArgs,
  parseBulkResponse,
  resolveEndpoint,
  type AdvisoryLookup,
  type BulkAdvisory,
} from "../lib/audit-prod-cves";

const NONE = new Set<string>();

function advisory(ghsa: string, severity = "high"): BulkAdvisory {
  return {
    severity,
    title: `planted ${ghsa}`,
    url: `https://github.com/advisories/${ghsa}`,
    vulnerable_versions: "*",
  };
}

/**
 * A fake bulk endpoint. `table` maps name -> version -> advisories, and the
 * answer for a name is every advisory of any submitted version, exactly as the
 * real endpoint behaves. `calls` records every request.
 */
function fakeEndpoint(table: Record<string, Record<string, BulkAdvisory[]>>) {
  const calls: Array<Record<string, string[]>> = [];
  const lookup: AdvisoryLookup = async (query) => {
    calls.push(query);
    const out: Record<string, BulkAdvisory[]> = {};
    for (const [name, versions] of Object.entries(query)) {
      const hits = versions.flatMap((v) => table[name]?.[v] ?? []);
      if (hits.length > 0) out[name] = hits;
    }
    return out;
  };
  return { lookup, calls };
}

type Entry = { version: string; name?: string; dev?: boolean };
const lock = (packages: Record<string, Entry>) => ({
  packages: { "": { version: "1.0.0" }, ...packages },
});

const BAD = {
  badpkg: { "1.0.0": [advisory("GHSA-aaaa-bbbb-cccc")] },
};

describe("evaluatePr (the PR check)", () => {
  it("1: a PR that changes no dependency passes while the base already has an advisory", async () => {
    const { lookup } = fakeEndpoint(BAD);
    const same = lock({ "node_modules/badpkg": { version: "1.0.0" } });
    const out = await evaluatePr({
      headLockfile: same,
      baseLockfile: same,
      ignoredGhsas: NONE,
      lookup,
    });
    expect(out.added).toHaveLength(0);
    expect(out.inherited).toHaveLength(1);
  });

  it("2: a PR that adds a package with a known advisory fails", async () => {
    const { lookup } = fakeEndpoint(BAD);
    const out = await evaluatePr({
      headLockfile: lock({ "node_modules/badpkg": { version: "1.0.0" } }),
      baseLockfile: lock({ "node_modules/fine": { version: "1.0.0" } }),
      ignoredGhsas: NONE,
      lookup,
    });
    expect(out.added.map((f) => f.name)).toEqual(["badpkg"]);
    expect(out.inherited).toHaveLength(0);
  });

  it("3: a second copy of an unsafe version the base already ships is a new finding", async () => {
    const { lookup } = fakeEndpoint(BAD);
    const out = await evaluatePr({
      headLockfile: lock({
        "node_modules/badpkg": { version: "1.0.0" },
        "node_modules/other/node_modules/badpkg": { version: "1.0.0" },
      }),
      baseLockfile: lock({ "node_modules/badpkg": { version: "1.0.0" } }),
      ignoredGhsas: NONE,
      lookup,
    });
    expect(out.added).toHaveLength(1);
    expect(out.inherited).toHaveLength(1);
  });

  it("3b: moving the one unsafe copy to another path adds nothing", async () => {
    const { lookup } = fakeEndpoint(BAD);
    const out = await evaluatePr({
      headLockfile: lock({ "node_modules/badpkg": { version: "1.0.0" } }),
      baseLockfile: lock({
        "node_modules/other/node_modules/badpkg": { version: "1.0.0" },
      }),
      ignoredGhsas: NONE,
      lookup,
    });
    expect(out.added).toHaveLength(0);
    expect(out.inherited).toHaveLength(1);
  });

  it("4: moving from one unsafe version to another unsafe version is a new finding", async () => {
    const { lookup } = fakeEndpoint({
      ws: {
        "8.21.3": [advisory("GHSA-1111-2222-3333")],
        "8.20.0": [advisory("GHSA-4444-5555-6666")],
      },
    });
    const out = await evaluatePr({
      headLockfile: lock({ "node_modules/ws": { version: "8.20.0" } }),
      baseLockfile: lock({ "node_modules/ws": { version: "8.21.3" } }),
      ignoredGhsas: NONE,
      lookup,
    });
    expect(out.added.map((f) => `${f.name}@${f.version}`)).toEqual(["ws@8.20.0"]);
  });

  it("5: moving an unsafe package from development to production is a new finding", async () => {
    const { lookup } = fakeEndpoint(BAD);
    const out = await evaluatePr({
      headLockfile: lock({ "node_modules/badpkg": { version: "1.0.0" } }),
      baseLockfile: lock({
        "node_modules/badpkg": { version: "1.0.0", dev: true },
      }),
      ignoredGhsas: NONE,
      lookup,
    });
    expect(out.added).toHaveLength(1);
  });

  it("6: an unsafe package installed under an npm alias is still found", async () => {
    const { lookup, calls } = fakeEndpoint(BAD);
    const out = await evaluatePr({
      headLockfile: lock({
        "node_modules/harmless-alias": { name: "badpkg", version: "1.0.0" },
      }),
      baseLockfile: lock({}),
      ignoredGhsas: NONE,
      lookup,
    });
    expect(out.added.map((f) => f.name)).toEqual(["badpkg"]);
    expect(calls[0]).toEqual({ badpkg: ["1.0.0"] });
  });

  it("8: the base and the head are judged from one advisory answer", async () => {
    const { lookup, calls } = fakeEndpoint(BAD);
    await evaluatePr({
      headLockfile: lock({ "node_modules/headonly": { version: "1.0.0" } }),
      baseLockfile: lock({ "node_modules/baseonly": { version: "2.0.0" } }),
      ignoredGhsas: NONE,
      lookup,
    });
    expect(calls).toHaveLength(1);
    expect(Object.keys(calls[0]).sort()).toEqual(["baseonly", "headonly"]);
  });

  it("9: a lookup that fails fails the evaluation, it never reads as clean", async () => {
    const lookup: AdvisoryLookup = async () => {
      throw new Error("bulk advisory endpoint returned HTTP 500");
    };
    await expect(
      evaluatePr({
        headLockfile: lock({ "node_modules/a": { version: "1.0.0" } }),
        baseLockfile: lock({ "node_modules/a": { version: "1.0.0" } }),
        ignoredGhsas: NONE,
        lookup,
      }),
    ).rejects.toThrow("HTTP 500");
  });

  it("10: a base lockfile with no packages map throws instead of meaning 'nothing added'", async () => {
    const { lookup } = fakeEndpoint(BAD);
    await expect(
      evaluatePr({
        headLockfile: lock({ "node_modules/badpkg": { version: "1.0.0" } }),
        baseLockfile: {},
        ignoredGhsas: NONE,
        lookup,
      }),
    ).rejects.toThrow("no packages map");
  });

  it("11: moderate advisories and ignored GHSAs are not findings on either side", async () => {
    const { lookup } = fakeEndpoint({
      badpkg: { "1.0.0": [advisory("GHSA-aaaa-bbbb-cccc")] },
      mild: { "1.0.0": [advisory("GHSA-7777-8888-9999", "moderate")] },
    });
    const out = await evaluatePr({
      headLockfile: lock({
        "node_modules/badpkg": { version: "1.0.0" },
        "node_modules/mild": { version: "1.0.0" },
      }),
      baseLockfile: lock({}),
      ignoredGhsas: new Set(["GHSA-aaaa-bbbb-cccc"]),
      lookup,
    });
    expect(out.added).toHaveLength(0);
    expect(out.inherited).toHaveLength(0);
  });
});

describe("attributeAdvisories", () => {
  it("7: with a safe and an unsafe version of one package, only the unsafe copy is a finding", async () => {
    const { lookup, calls } = fakeEndpoint({
      lodash: { "4.17.15": [advisory("GHSA-35jh-r3h4-6jhm")] },
    });
    const out = await attributeAdvisories(
      { lodash: ["4.17.21", "4.17.15"] },
      lookup,
    );
    expect([...out.keys()]).toEqual(["lodash@4.17.15"]);
    // one request for everything, then one per version of the flagged package
    expect(calls).toHaveLength(3);
  });

  it("asks once and no more when nothing is flagged", async () => {
    const { lookup, calls } = fakeEndpoint({});
    await attributeAdvisories({ a: ["1.0.0", "2.0.0"] }, lookup);
    expect(calls).toHaveLength(1);
  });

  it("fails closed when a package is flagged for its versions together but for none alone", async () => {
    // The list moved between the first request and the per-version re-asks.
    let call = 0;
    const lookup: AdvisoryLookup = async () => {
      call += 1;
      return call === 1 ? { lodash: [advisory("GHSA-35jh-r3h4-6jhm")] } : {};
    };
    await expect(
      attributeAdvisories({ lodash: ["4.17.15", "4.17.21"] }, lookup),
    ).rejects.toThrow("answers disagree");
  });

  it("rejects an answer about a package it did not ask about", async () => {
    const lookup: AdvisoryLookup = async () => ({
      stranger: [advisory("GHSA-aaaa-bbbb-cccc")],
    });
    await expect(attributeAdvisories({ a: ["1.0.0"] }, lookup)).rejects.toThrow(
      "not asked about",
    );
  });
});

describe("evaluateFull (main, schedule and release paths)", () => {
  it("fails on every advisory in the lockfile, however old", async () => {
    const { lookup } = fakeEndpoint(BAD);
    const out = await evaluateFull({
      lockfile: lock({
        "node_modules/badpkg": { version: "1.0.0" },
        "node_modules/dev-only": { version: "1.0.0", dev: true },
      }),
      ignoredGhsas: NONE,
      lookup,
    });
    expect(out.findings).toHaveLength(1);
  });
});

describe("diffFindings", () => {
  it("counts per copy, so removing one copy and adding another nets to nothing", () => {
    const f = (path: string) => ({
      name: "x",
      ghsa: "GHSA-aaaa-bbbb-cccc",
      adv: advisory("GHSA-aaaa-bbbb-cccc"),
      path,
      version: "1.0.0",
      key: "x@1.0.0|GHSA-aaaa-bbbb-cccc",
    });
    const { added, inherited } = diffFindings([f("a")], [f("b")]);
    expect(added).toHaveLength(0);
    expect(inherited).toHaveLength(1);
  });
});

describe("listProdInstalls / depsFromInstalls", () => {
  it("reads the real name of an aliased install and skips dev and versionless entries", () => {
    const installs = listProdInstalls(
      lock({
        "node_modules/alias": { name: "real", version: "1.0.0" },
        "node_modules/dev": { version: "1.0.0", dev: true },
        "node_modules/@scope/pkg": { version: "2.0.0" },
      }),
    );
    expect(depsFromInstalls(installs)).toEqual({
      real: ["1.0.0"],
      "@scope/pkg": ["2.0.0"],
    });
  });
});

// Kind: "malformed input accepted as clean" (Codex discovery, 02/12/2026, two
// instances). The design answer is one owner per boundary: one lockfile
// validator that every lockfile read goes through, and one checked endpoint
// call that every advisory request goes through.
describe("malformed lockfile is 'could not check', never 'nothing installed'", () => {
  const cases: Array<[string, unknown]> = [
    ["a packages array", { packages: [] }],
    ["a null packages map", { packages: null }],
    ["a packages entry that is not an object", { packages: { "node_modules/a": null } }],
    ["a string packages map", { packages: "x" }],
  ];
  for (const [label, bad] of cases) {
    it(`listProdInstalls refuses ${label}`, () => {
      expect(() => listProdInstalls(bad as never)).toThrow("package-lock.json");
    });
  }

  it("evaluatePr exits via a throw when the BASE lockfile has a packages array", async () => {
    const { lookup } = fakeEndpoint({});
    await expect(
      evaluatePr({
        headLockfile: lock({}),
        baseLockfile: { packages: [] } as never,
        ignoredGhsas: NONE,
        lookup,
      }),
    ).rejects.toThrow("package-lock.json");
  });

  it("evaluatePr throws when the HEAD lockfile has a packages array", async () => {
    const { lookup } = fakeEndpoint({});
    await expect(
      evaluatePr({
        headLockfile: { packages: [] } as never,
        baseLockfile: lock({}),
        ignoredGhsas: NONE,
        lookup,
      }),
    ).rejects.toThrow("package-lock.json");
  });
});

describe("the root project entry is not a dependency", () => {
  it("skips the empty path even when it carries a name, and never asks the endpoint about it", async () => {
    const root = { packages: { "": { name: "restoreassist", version: "1.0.0" } } };
    expect(listProdInstalls(root)).toEqual([]);
    const { lookup, calls } = fakeEndpoint({
      restoreassist: { "1.0.0": [advisory("GHSA-aaaa-bbbb-cccc")] },
    });
    const result = await evaluatePr({
      headLockfile: root,
      baseLockfile: root,
      ignoredGhsas: NONE,
      lookup,
    });
    expect(result.added).toEqual([]);
    expect(JSON.stringify(calls)).not.toContain("restoreassist");
  });
});

describe("every advisory request is checked, including the per-version re-asks", () => {
  it("rejects an unrequested package name in a per-version answer", async () => {
    const lookup: AdvisoryLookup = async (query) => {
      const names = Object.keys(query);
      if (names.length === 1 && query.a?.length === 2) {
        return { a: [advisory("GHSA-aaaa-bbbb-cccc")] };
      }
      if (query.a?.[0] === "1") {
        return {
          a: [advisory("GHSA-aaaa-bbbb-cccc")],
          stranger: [advisory("GHSA-dddd-eeee-ffff")],
        };
      }
      return {};
    };
    await expect(
      attributeAdvisories({ a: ["1", "2"] }, lookup),
    ).rejects.toThrow("not asked about");
  });

  it("rejects an unrequested package name even when its advisory list is empty", async () => {
    const lookup: AdvisoryLookup = async () => ({ stranger: [] });
    await expect(attributeAdvisories({ a: ["1.0.0"] }, lookup)).rejects.toThrow(
      "not asked about",
    );
  });
});

describe("parseBulkResponse (a drifted answer must not read as clean)", () => {
  it.each([
    ["null", null],
    ["an array", []],
    ["a string", "ok"],
    ["a non-array advisory list", { a: {} }],
    ["an entry with no severity", { a: [{ url: "https://x/GHSA-aaaa-bbbb-cccc" }] }],
    ["an entry with no url", { a: [{ severity: "high" }] }],
  ])("rejects %s", (_label, raw) => {
    expect(() => parseBulkResponse(raw)).toThrow();
  });

  it("accepts the empty object and a real-shaped advisory", () => {
    expect(parseBulkResponse({})).toEqual({});
    expect(
      parseBulkResponse({
        a: [{ id: 1, severity: "high", url: "https://x", title: "t" }],
      }).a[0].severity,
    ).toBe("high");
  });
});

describe("parseArgs (a typo must not loosen the gate)", () => {
  it("defaults to the full audit", () => {
    expect(parseArgs([])).toEqual({
      mode: "full",
      lockfile: "package-lock.json",
      baseLockfile: null,
    });
  });

  it("accepts the PR form", () => {
    expect(parseArgs(["--mode=pr", "--base-lockfile=base.json"])).toMatchObject({
      mode: "pr",
      baseLockfile: "base.json",
    });
  });

  it.each([
    [["--mode=pr"]],
    [["--mode=full", "--base-lockfile=base.json"]],
    [["--mode=sometimes"]],
    [["--mode="]],
    [["--nope=1"]],
    [["--mode"]],
  ])("refuses %j", (argv) => {
    expect(() => parseArgs(argv)).toThrow();
  });
});

describe("resolveEndpoint", () => {
  it("uses the npm registry unless a loopback override is given", () => {
    expect(resolveEndpoint(undefined)).toContain("registry.npmjs.org");
    expect(resolveEndpoint("http://127.0.0.1:4010/bulk")).toBe(
      "http://127.0.0.1:4010/bulk",
    );
  });

  it.each([
    ["http://example.com/bulk"],
    ["https://127.0.0.1/bulk"],
    ["http://127.0.0.1.example.com/bulk"],
    ["not a url"],
  ])("refuses %s", (override) => {
    expect(() => resolveEndpoint(override)).toThrow();
  });
});
