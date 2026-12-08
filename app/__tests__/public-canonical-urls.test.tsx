import { describe, it, expect, vi } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * RA-8542: the root layout used to declare canonical "/". A page that defines
 * no canonical of its own inherited it, which told search engines the page
 * duplicates the home page. Each indexable page below must declare its own, and
 * the root must declare none, so the inheritance cannot happen at all (07/12/2026:
 * /login, /sign, /capture, /invite and /portal were still canonicalised to the
 * home page that way).
 */
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
// The pages import next/font; only their exported metadata is under test.
vi.mock("next/font/local", () => ({ default: () => ({ className: "", variable: "" }) }));
vi.mock("next/font/google", () => ({ default: () => ({ className: "", variable: "" }) }));

const ROUTES = [
  { route: "signup", file: "layout.tsx" },
  { route: "privacy", file: "page.tsx" },
  { route: "terms", file: "page.tsx" },
  { route: "support", file: "page.tsx" },
  { route: "status", file: "page.tsx" },
  { route: "contractors", file: "page.tsx" },
] as const;

describe("indexable public pages declare their own canonical URL", () => {
  for (const { route, file } of ROUTES) {
    it(`/${route} canonicalises to itself, not the home page`, async () => {
      const path = join(process.cwd(), "app", route, file);
      expect(existsSync(path), `app/${route}/${file} exists`).toBe(true);
      const mod = await import(pathToFileURL(path).href);
      const alternates = mod.metadata?.alternates as
        | { canonical?: string }
        | undefined;
      expect(alternates?.canonical).toBe(`/${route}`);
    });
  }
});

describe("no route inherits a canonical it did not choose", () => {
  const appDir = join(process.cwd(), "app");

  it("the root layout declares no alternates at all", () => {
    const root = readFileSync(join(appDir, "layout.tsx"), "utf8");
    expect(root).not.toMatch(/alternates\s*:/);
  });

  it("a noindex route declares no canonical, or its own", () => {
    const noindex: { route: string; source: string }[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (entry.name === "__tests__" || entry.name === "node_modules")
          continue;
        const full = join(dir, entry.name);
        for (const base of ["layout.tsx", "page.tsx"]) {
          const file = join(full, base);
          if (!existsSync(file)) continue;
          const source = readFileSync(file, "utf8");
          if (/index:\s*false/.test(source)) {
            noindex.push({
              route: "/" + relative(appDir, full).split(sep).join("/"),
              source,
            });
          }
        }
        walk(full);
      }
    };
    walk(appDir);

    // Positive controls: the scan sees the routes it is meant to guard.
    const routes = noindex.map((n) => n.route);
    for (const expected of ["/login", "/portal", "/sign/[token]", "/capture/[token]", "/invite/[token]", "/landing/claim-folio"]) {
      expect(routes).toContain(expected);
    }

    for (const { route, source } of noindex) {
      const match = source.match(/canonical\s*:\s*["'`]([^"'`]*)["'`]/);
      if (!match) continue;
      expect(
        match[1],
        `${route} is noindex but canonicalises to ${match[1]}`,
      ).toBe(route);
    }
  });
});
