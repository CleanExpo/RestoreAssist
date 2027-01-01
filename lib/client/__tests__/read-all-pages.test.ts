import { afterEach, expect, it, vi } from "vitest";
import { readAllPages } from "../read-all-pages";

type Page = { rows: number[]; next?: string | null; truncated?: boolean };
const isPage = (body: any): body is Page => Array.isArray(body?.rows);
const answers = (...pages: unknown[]) => {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(url);
    if (asked.length > 9) throw new Error("It never ended");
    return Response.json(pages[Math.min(asked.length, pages.length) - 1]);
  });
  return asked;
};
const read = (wanted?: () => boolean) => readAllPages("/list?from=1", isPage, "Not loaded", wanted);
afterEach(() => vi.unstubAllGlobals());

it("reads every page", async () => {
  const asked = answers({ rows: [1], next: "a/b" }, { rows: [2], next: null });
  expect((await read())?.flatMap(({ rows }) => rows)).toEqual([1, 2]);
  expect(asked).toEqual(["/list?from=1", "/list?from=1&after=a%2Fb"]);
});

it.each([
  ["leads back to a page already read", [{ rows: [1], next: "a" }]],
  ["says there is more, and not where", [{ rows: [1], next: "" }]],
  ["is cut short, from before there were pages", [{ rows: [1], truncated: true }]],
])("does not take a list for whole when an answer %s", async (_name, pages) => {
  answers(...pages);
  await expect(read()).rejects.toThrow(/Not all of them/);
});

it("takes a short list from before there were pages as whole", async () => {
  answers({ rows: [1], truncated: false });
  expect(await read()).toHaveLength(1);
});

it("gives the status of one that failed, and nothing to nobody", async () => {
  vi.stubGlobal("fetch", async () => Response.json({}, { status: 404 }));
  await expect(read()).rejects.toMatchObject({ status: 404, message: "Not loaded" });
  expect(await read(() => false)).toBeNull();
});
