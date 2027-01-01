import { describe, expect, it } from "vitest";
import "../pdf-pages";

// On its own file so nothing has read a PDF yet: pdf.js registers the worker
// itself on first use here, but on the server that file was never packed.
describe("RA-9215: the PDF worker is part of the build", () => {
  it("is registered by loading the reader, before any PDF is opened", () => {
    expect((globalThis as { pdfjsWorker?: { WorkerMessageHandler?: unknown } }).pdfjsWorker?.WorkerMessageHandler).toBeDefined();
  });
});
