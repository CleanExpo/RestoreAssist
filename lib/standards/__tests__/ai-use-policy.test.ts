import { beforeEach, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => ({
  listDriveItems: vi.fn(),
  downloadDriveFile: vi.fn(),
  embedBatch: vi.fn(),
  reportError: vi.fn(),
}));
vi.mock("@/lib/google-drive", () => ({
  getStandardsFolderId: () => "folder",
  listDriveItems: spies.listDriveItems,
  downloadDriveFile: spies.downloadDriveFile,
  searchDriveFiles: vi.fn(),
}));
vi.mock("@/lib/rag/embed", () => ({ embedBatch: spies.embedBatch }));
vi.mock("@/lib/observability", () => ({ reportError: spies.reportError }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { retrieveRelevantStandards } from "@/lib/standards-retrieval";
import { runStandardsIngest } from "@/lib/rag/run-standards-ingest";
import { STANDARDS_TEXT_TO_AI_PERMITTED } from "@/lib/standards/ai-use-policy";
import { main as ingestIicrc } from "@/scripts/lib/ingest-iicrc";
import { main as ingestRemote } from "@/scripts/lib/ingest-standards-remote";
import { main as ingestSummaries } from "@/scripts/lib/ingest-standards";

beforeEach(() => vi.clearAllMocks());

it("is off until a licensor gives written permission", () => {
  expect(STANDARDS_TEXT_TO_AI_PERMITTED).toBe(false);
});

it("never opens a standards document for a report, even with a working AI key", async () => {
  const context = await retrieveRelevantStandards({ reportType: "water" }, "a-key");
  expect(context).toMatchObject({ documents: [], degraded: true, degradedReason: "ai_use_policy" });
  expect(spies.listDriveItems).not.toHaveBeenCalled();
  expect(spies.downloadDriveFile).not.toHaveBeenCalled();
  expect(spies.reportError).not.toHaveBeenCalled();
});

it("refuses to embed pasted standards text", async () => {
  await expect(
    runStandardsIngest({
      standard: "S500",
      edition: "2025",
      jurisdiction: "AU",
      provenance: "authoritative-standard",
      files: [{ name: "a", text: "made-up text" }],
    }),
  ).rejects.toThrow(/written permission/);
  expect(spies.embedBatch).not.toHaveBeenCalled();
});

it.each([
  ["ingest-iicrc", ingestIicrc],
  ["ingest-standards-remote", ingestRemote],
  ["ingest-standards", ingestSummaries],
])("%s stops before reading anything", async (_name, main) => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await main()).toBe(1);
  expect(error).toHaveBeenCalledWith(expect.stringMatching(/written permission/));
  error.mockRestore();
});
