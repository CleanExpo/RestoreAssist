import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

// RA-8773: if the ZIP writer fails while a PDF is still being drawn, the
// failure must come back to the caller as a rejected build. Before, the
// writer's error was left unhandled until the loop finished, which Node can
// treat as a crash of the whole process.

const fakeArchive = new EventEmitter() as EventEmitter & {
  append: () => void;
  finalize: () => Promise<void>;
};
fakeArchive.append = () => undefined;
fakeArchive.finalize = async () => undefined;

vi.mock("@/lib/exports/create-zip-archive", () => ({
  createZipArchive: () => fakeArchive,
}));
vi.mock("@/lib/reports/render-report-pdf", () => ({
  MAX_REPORT_PDF_BYTES: 60 * 1024 * 1024,
}));

import { buildReportsZip } from "@/lib/reports/build-reports-zip";

describe("buildReportsZip: the ZIP writer fails mid-build", () => {
  it("rejects with the writer's error instead of leaving it unhandled", async () => {
    const render = vi.fn(async () => {
      // The writer fails while this PDF is still being drawn.
      fakeArchive.emit("error", new Error("disk full"));
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { ok: true as const, bytes: new Uint8Array([37, 80, 68, 70]), reportNumber: "R1" };
    });
    await expect(
      buildReportsZip(
        [
          { id: "r1", reportNumber: "R1", clientName: null },
          { id: "r2", reportNumber: "R2", clientName: null },
          { id: "r3", reportNumber: "R3", clientName: null },
        ],
        { requested: 3, notAvailable: 0, render },
      ),
    ).rejects.toThrow("disk full");
  });
});
