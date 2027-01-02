// @vitest-environment jsdom
/** A variation waiting for an answer stops the job closing, so the job page is where it is answered. */
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/use-organization-gst", () => ({ useOrganizationGst: () => ({ treatment: { country: "AU" } }) }));
import { ScopeVariationLog } from "../ScopeVariationLog";

const row = { id: "v1", approvedAt: "2026-12-01T02:00:00Z", reason: "Extra wall", authorisationSource: "INSURER_EMAIL", costDeltaCents: 125000, status: "PENDING" };
let status: string;
let refuse: string | null;
const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
  if (init?.method === "PATCH") {
    if (refuse) return new Response(JSON.stringify({ error: refuse }), { status: 409 });
    status = JSON.parse(String(init.body)).status;
  }
  return new Response(JSON.stringify({ data: status ? [{ ...row, status }] : [] }));
});

beforeEach(() => {
  cleanup();
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  status = "PENDING";
  refuse = null;
});

describe("ScopeVariationLog", () => {
  it.each([["Approve", "APPROVED", "Approved"], ["Reject", "REJECTED", "Rejected"]])("lets an admin %s one", async (button, sent, shown) => {
    render(<ScopeVariationLog inspectionId="job" canDecide />);
    fireEvent.click(await screen.findByRole("button", { name: `${button}: Extra wall` }));
    expect(await screen.findByText(shown)).toBeInTheDocument();
    const call = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH");
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ variationId: "v1", status: sent });
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("tells a manager who can answer it", async () => {
    render(<ScopeVariationLog inspectionId="job" canDecide={false} />);
    expect(await screen.findByText(/An admin can approve or reject/)).toBeInTheDocument();
    expect(screen.getByText("$1,250.00")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says why an answer wasn't saved", async () => {
    refuse = "Only PENDING variations can be approved or rejected";
    render(<ScopeVariationLog inspectionId="job" canDecide />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve: Extra wall" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(refuse);
  });

  it("shows nothing on a job with none", async () => {
    status = "";
    const { container } = render(<ScopeVariationLog inspectionId="job" canDecide />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });
});
