import { beforeEach, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => ({
  listDriveItems: vi.fn(),
  downloadDriveFile: vi.fn(),
  embedBatch: vi.fn(),
  reportError: vi.fn(),
  embedText: vi.fn(),
  queryRaw: vi.fn(),
  findChunks: vi.fn(),
}));
vi.mock("@/lib/google-drive", () => ({
  getStandardsFolderId: () => "folder",
  listDriveItems: spies.listDriveItems,
  downloadDriveFile: spies.downloadDriveFile,
  searchDriveFiles: vi.fn(),
}));
vi.mock("@/lib/rag/embed", () => ({
  embedBatch: spies.embedBatch,
  embedText: spies.embedText,
}));
vi.mock("@/lib/observability", () => ({ reportError: spies.reportError }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    $queryRawUnsafe: spies.queryRaw,
    iicrcChunk: { findMany: spies.findChunks },
    evidenceItem: {
      findUnique: vi.fn(async () => ({
        evidenceClass: "MOISTURE_READING",
        structuredData: null,
      })),
      findMany: vi.fn(async () => []),
    },
  },
}));

import { retrieveRelevantStandards } from "@/lib/standards-retrieval";
import { retrieveForCitation, retrieveForReasoning } from "@/lib/rag/retrieve";
import { findRelated } from "@/lib/knowledge";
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

it.each([
  ["citations", retrieveForCitation],
  ["reasoning", retrieveForReasoning],
])("hands no stored standards text to %s, even if the table has rows", async (_name, retrieve) => {
  spies.embedText.mockResolvedValue([0.1]);
  spies.queryRaw.mockResolvedValue([{ id: "c1", content: "stored text" }]);
  expect(await retrieve("drying", { apiKey: "a-key" })).toEqual([]);
  expect(spies.embedText).not.toHaveBeenCalled();
  expect(spies.queryRaw).not.toHaveBeenCalled();
});

it("keeps stored standards out of the job knowledge graph", async () => {
  spies.findChunks.mockResolvedValue([{ id: "c1", standard: "S500" }]);
  await findRelated({
    entity: { type: "EvidenceItem", id: "e1" },
    relation: "similarTo",
  });
  expect(spies.findChunks).not.toHaveBeenCalled();
});
