// @vitest-environment jsdom
// RA-8809: the server can now refuse a request or an answer for a reason the
// user can act on. The panel used to do nothing at all.
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const toastError = vi.hoisted(() => vi.fn());
vi.mock("react-hot-toast", () => ({
  default: { error: toastError, success: vi.fn() },
}));
// The real select needs a browser's pointer events; a native one stands in.
vi.mock("@/components/ui/select", () => ({
  Select: ({
    value,
    onValueChange,
  }: {
    value: string;
    onValueChange: (value: string) => void;
    children: ReactNode;
  }) => (
    <select
      aria-label="Approval type"
      value={value}
      onChange={(e) => onValueChange(e.target.value)}
    >
      <option value="">Select</option>
      <option value="COST_ESTIMATE">Cost Estimate</option>
    </select>
  ),
  SelectContent: () => null,
  SelectItem: () => null,
  SelectTrigger: () => null,
  SelectValue: () => null,
}));

import ApprovalPanel from "../reports/ApprovalPanel";

const pending = {
  id: "ap_1",
  reportId: "rep_1",
  approvalType: "COST_ESTIMATE",
  status: "PENDING",
  createdAt: "2026-12-01T00:00:00.000Z",
  requestedAt: "2026-12-01T00:00:00.000Z",
  respondedAt: null,
  clientComments: null,
  amount: 100,
  open: true,
};

function serverRefuses(message: string, approvals = [pending], earlier: object[] = []) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? {
            ok: false,
            status: 409,
            headers: new Headers(),
            json: async () => ({ error: { code: "CONFLICT", message } }),
          }
        : {
            ok: true,
            status: 200,
            json: async () => ({ approvals, earlier }),
          },
    ),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  toastError.mockReset();
});

describe("ApprovalPanel refusals", () => {
  it("shows why an answer was refused", async () => {
    serverRefuses("This cost approval has already been answered.");
    render(<ApprovalPanel reportId="rep_1" />);

    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        "This cost approval has already been answered.",
      ),
    );
  });

  it("shows why a request was refused and keeps the form open", async () => {
    serverRefuses("Save the estimate before asking the client to approve it.");
    render(<ApprovalPanel reportId="rep_1" />);

    fireEvent.click(
      await screen.findByRole("button", { name: /Request Approval/ }),
    );
    fireEvent.change(await screen.findByLabelText("Approval type"), {
      target: { value: "COST_ESTIMATE" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        "Save the estimate before asking the client to approve it.",
      ),
    );
    expect(screen.getByRole("button", { name: "Submit" })).toBeInTheDocument();
  });

  it("a refused request is a new request the next time, not a replay of the refusal", async () => {
    serverRefuses("Save the estimate first.");
    render(<ApprovalPanel reportId="rep_1" />);
    fireEvent.click(await screen.findByRole("button", { name: /Request Approval/ }));
    fireEvent.change(await screen.findByLabelText("Approval type"), {
      target: { value: "COST_ESTIMATE" },
    });
    for (const times of [1, 2]) {
      fireEvent.click(await screen.findByRole("button", { name: "Submit" }));
      await waitFor(() => expect(toastError).toHaveBeenCalledTimes(times));
    }
    const keys = vi
      .mocked(fetch)
      .mock.calls.filter(([, init]) => init?.method === "POST")
      .map(([, init]) => (init!.headers as Record<string, string>)["Idempotency-Key"]);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("offers no answer on a request that has to be asked again", async () => {
    serverRefuses("", [{ ...pending, open: false }]);
    render(<ApprovalPanel reportId="rep_1" />);
    expect(await screen.findByText(/Request it again/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("keeps an earlier answer and the client's note where the office can read them", async () => {
    serverRefuses("", [], [
      {
        id: "client-retired:ap_0",
        approvalType: "COST_ESTIMATE",
        status: "REJECTED",
        amount: 2677.14,
        respondedAt: "2026-12-02T00:00:00.000Z",
        retiredAt: "2026-12-03T00:00:00.000Z",
        clientComments: "Too dear",
      },
    ]);
    render(<ApprovalPanel reportId="rep_1" />);
    expect(await screen.findByText("Earlier answers (1)")).toBeInTheDocument();
    expect(screen.getByText(/Too dear/)).toBeInTheDocument();
    expect(screen.getByText(/2,677.14/)).toBeInTheDocument();
    expect(screen.getByText(/No longer counts/)).toBeInTheDocument();
  });
});
