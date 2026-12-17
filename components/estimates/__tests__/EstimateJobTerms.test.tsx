// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react-hot-toast", () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import toast from "react-hot-toast";
import { EstimateJobTerms, jobTermsFromEstimate } from "../EstimateJobTerms";

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("EstimateJobTerms", () => {
  it("reads the job's saved override from the estimate", () => {
    expect(jobTermsFromEstimate({ termsType: "DEPOSIT", depositPercent: 50, netDays: 14, termsNote: null })).toEqual({
      termsType: "DEPOSIT",
      depositPercent: "50",
      netDays: "14",
      termsNote: "",
    });
    expect(jobTermsFromEstimate(null).termsType).toBe("");
  });

  it("loads this job's terms and saves a change through the terms route", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { estimate: { id: "est_1", termsType: "NET_DAYS", netDays: 30 } }))
      .mockResolvedValueOnce(jsonResponse(200, { data: { terms: {} } }));
    vi.stubGlobal("fetch", fetchMock);
    render(<EstimateJobTerms estimateId="est_1" status="DRAFT" />);
    const select = (await screen.findByLabelText("Payment terms")) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("NET_DAYS"));
    fireEvent.change(select, { target: { value: "DEPOSIT" } });
    fireEvent.change(screen.getByLabelText("Deposit (%)"), { target: { value: "50" } });
    fireEvent.click(screen.getByRole("button", { name: "Save payment terms" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe("/api/estimates/est_1/terms");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body)).toEqual({ termsType: "DEPOSIT", depositPercent: 50, netDays: 30, termsNote: null });
    expect(toast.success).toHaveBeenCalled();
  });

  it("shows the server's refusal in plain words", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse(200, { estimate: { id: "est_1" } }))
        .mockResolvedValueOnce(jsonResponse(404, { error: { code: "NOT_FOUND", message: "Estimate not found" } })),
    );
    render(<EstimateJobTerms estimateId="est_1" status="DRAFT" />);
    const button = await screen.findByRole("button", { name: "Save payment terms" });
    await waitFor(() => expect(button).not.toBeDisabled());
    fireEvent.click(button);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Estimate not found"));
  });

  it("keeps an accepted quote's terms fixed", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(200, { estimate: { id: "est_1" } })));
    render(<EstimateJobTerms estimateId="est_1" status="APPROVED" />);
    expect(await screen.findByText(/its payment terms are fixed/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save payment terms" })).toBeNull();
    expect(screen.getByLabelText("Payment terms")).toBeDisabled();
  });

  it("asks for the quote to be saved first", () => {
    render(<EstimateJobTerms estimateId={null} status="DRAFT" />);
    expect(screen.getByText(/Save the quote first/)).toBeInTheDocument();
  });
});
