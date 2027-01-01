import { describe, expect, it } from "vitest";

import { RESOURCE_TOPICS, getRelatedGuides } from "@/lib/resource-topics";
import { getAllResources, getResourceSeoTitle } from "@/lib/resources";

const links = RESOURCE_TOPICS.flatMap((topic) => topic.guides);

describe("resource topics", () => {
  it("links every published guide exactly once, and nothing else", async () => {
    const published = (await getAllResources()).map((r) => r.slug).sort();
    expect(published.length).toBeGreaterThan(0);
    expect(links.map((l) => l.slug).sort()).toEqual(published);
  });

  it("names no standards body or designation in a link (RA-8844)", () => {
    for (const { label } of links) {
      expect(label).not.toMatch(/IICRC|\bS\d{3}\b/);
    }
  });

  it("offers related guides on every guide, never the guide itself", () => {
    for (const { slug } of links) {
      const related = getRelatedGuides(slug).map((r) => r.slug);
      expect(related.length, slug).toBeGreaterThan(0);
      expect(related).not.toContain(slug);
    }
    expect(getRelatedGuides("no-such-guide")).toEqual([]);
  });
});

describe("resource page titles", () => {
  it("are unique and leave the site name to the root layout", async () => {
    const titles = (await getAllResources()).map(getResourceSeoTitle);
    expect(new Set(titles).size).toBe(titles.length);
    for (const title of titles) {
      expect(title).not.toMatch(/[|-] RestoreAssist$/);
      expect(title.length, title).toBeLessThanOrEqual(60);
    }
  });
});

describe("tables inside guides", () => {
  it("are each placed once, with every row as wide as its header", async () => {
    const all = await getAllResources();
    expect(all.some((r) => r.tables?.length)).toBe(true);
    for (const { slug, transcript, tables = [] } of all) {
      const placed = [...transcript.matchAll(/^\{\{table:(\d+)\}\}$/gm)].map((m) => Number(m[1]));
      expect(placed, slug).toEqual(tables.map((_, i) => i + 1));
      for (const { columns, rows } of tables) {
        for (const row of rows) expect(row, slug).toHaveLength(columns.length);
      }
    }
  });
});

describe("a merged guide", () => {
  it("redirects to its replacement and is no longer published", async () => {
    const { default: config } = await import("../../next.config.mjs");
    const redirects = await config.redirects();
    expect(redirects).toContainEqual({
      source: "/resources/water-damage-category-guide",
      destination: "/resources/iicrc-damage-classes",
      permanent: true,
    });
    const slugs = (await getAllResources()).map((r) => r.slug);
    expect(slugs).not.toContain("water-damage-category-guide");
    expect(slugs).toContain("iicrc-damage-classes");
  });
});

describe("links inside guides", () => {
  it("only point to guides that exist", async () => {
    const all = await getAllResources();
    const slugs = new Set(all.map((r) => r.slug));
    const targets = all.flatMap((r) =>
      [...r.transcript.matchAll(/\]\(\/resources\/([^)#]+)\)/g)].map((m) => m[1]),
    );
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) expect(slugs, target).toContain(target);
  });
});
