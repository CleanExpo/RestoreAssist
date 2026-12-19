/**
 * @vitest-environment jsdom
 *
 * RA-9215: what the import left out reaches the owner's screen.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import ImportPricingPage from "../page";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const line = {
  code: null, description: "Air mover", unit: "day", amount: 40, gst: "exclusive", category: "Drying",
  source: { kind: "pdf", page: 1, quote: "Air mover $40" }, warnings: [],
};

function upload(usedAi: boolean, unread: string[], withoutCode = 0) {
  const proposal = { fileName: "r.pdf", fileKind: "pdf", rows: [line], requirements: [], skippedRows: 0, unread, usedAi };
  const xero = { connected: true, suggestions: [{ category: "Drying", accountCode: "200", taxType: "OUTPUT" }], withoutCode };
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: { proposal, xero } }))));
  render(<ImportPricingPage />);
  fireEvent.change(screen.getByLabelText("Rates spreadsheet or contract PDF"), { target: { files: [new File(["x"], "r.pdf")] } });
}

describe("the import page", () => {
  it("lists every note, warns that AI can miss a line, and says how many categories have no Xero code", async () => {
    upload(true, ["Note one.", "Note two."], 3);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Note one.");
    expect(alert.textContent).toContain("Note two.");
    expect(screen.getByText(/can miss a line.*pictures or form boxes/)).toBeTruthy();
    expect(screen.getByText(/3 more have no code here/)).toBeTruthy();
  });

  it("says nothing was read or saved when the host refuses a large file before our code runs", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("Request Entity Too Large", { status: 413 })));
    render(<ImportPricingPage />);
    fireEvent.change(screen.getByLabelText("Rates spreadsheet or contract PDF"), { target: { files: [new File(["x"], "r.pdf")] } });
    expect(await screen.findByText(/couldn't be read. Nothing was saved/)).toBeTruthy();
  });

  it("says a spreadsheet's pictures and comments aren't read, and shows no alert when nothing was left out", async () => {
    upload(false, []);
    expect(await screen.findByText(/not pictures or comments/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/have no code here/)).toBeNull();
  });
});
