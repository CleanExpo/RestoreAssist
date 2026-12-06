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
};

function serverRefuses(message: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? {
            ok: false,
            status: 409,
            json: async () => ({ error: { code: "CONFLICT", message } }),
          }
        : {
            ok: true,
            status: 200,
            json: async () => ({ approvals: [pending] }),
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
});
