// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  waitFor,
  cleanup,
} from "@testing-library/react";
import { readFileSync } from "node:fs";
import path from "node:path";
import CloseJobPrompt from "../CloseJobPrompt";

const fetchMock = vi.fn();
global.fetch = fetchMock as unknown as typeof fetch;

const baseProps = {
  inspectionId: "ins_1",
  inspectionNumber: "NIR-2026-05-0001",
  completedAt: null,
  closeSummary: null,
  // RA-8711: RA-8683 made the page pass this prop; the RA-8680 rule below
  // wants every prop the page passes to be one this test passes.
  summaryWithheld: false,
  onClosed: vi.fn(),
};

beforeEach(() => {
  cleanup();
  fetchMock.mockReset();
  baseProps.onClosed.mockReset();
});

describe("CloseJobPrompt — locked terminal state", () => {
  it("renders Job Closed card with summary when completedAt is set", () => {
    render(
      <CloseJobPrompt
        {...baseProps}
        completedAt="2026-05-14T10:00:00.000Z"
        closeSummary="Job complete. Total $1,210."
      />,
    );
    expect(screen.getByText(/Job Closed/i)).toBeInTheDocument();
    expect(
      screen.getByText(/Inspection NIR-2026-05-0001 was closed/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Job complete\. Total \$1,210\./i),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/Only an owner or manager can see the close summary/i),
    ).not.toBeInTheDocument();
  });

  it("RA-8683: a viewer whose summary was withheld still gets the card, with a plain line in its place", () => {
    render(
      <CloseJobPrompt
        {...baseProps}
        completedAt="2026-05-14T10:00:00.000Z"
        closeSummary={null}
        summaryWithheld
      />,
    );
    expect(screen.getByText(/Job Closed/i)).toBeInTheDocument();
    expect(
      screen.getByText(/Inspection NIR-2026-05-0001 was closed/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Only an owner or manager can see the close summary."),
    ).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("$");
  });

  it("RA-8683: a closed job with no saved summary and nothing withheld shows no such line", () => {
    render(
      <CloseJobPrompt
        {...baseProps}
        completedAt="2026-05-14T10:00:00.000Z"
        closeSummary={null}
      />,
    );
    expect(screen.getByText(/Job Closed/i)).toBeInTheDocument();
    expect(
      screen.queryByText(/Only an owner or manager can see the close summary/i),
    ).not.toBeInTheDocument();
  });
});

describe("CloseJobPrompt — active state", () => {
  it("fetches the draft on mount and renders it in the textarea", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        draft: { text: "AI-drafted summary", inspectionNumber: "NIR-1" },
        source: "ai",
      }),
    });

    render(<CloseJobPrompt {...baseProps} />);

    await waitFor(() => {
      const ta = screen.getByLabelText(
        /Close summary draft/i,
      ) as HTMLTextAreaElement;
      expect(ta.value).toBe("AI-drafted summary");
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/inspections/ins_1/close-summary",
      expect.objectContaining({ method: "POST" }),
    );
    // RA-8680: the card sends no invoice ID. The server finds the job's own.
    const sent = fetchMock.mock.calls[0][1] as { body: string };
    expect(JSON.parse(sent.body)).toEqual({});
  });

  it("RA-8680: the card has no invoice prop, and the page passes none (test and wiring agree)", () => {
    const root = path.resolve(__dirname, "../../..");
    const card = readFileSync(
      path.join(root, "components/inspection/CloseJobPrompt.tsx"),
      "utf8",
    );
    const page = readFileSync(
      path.join(root, "app/dashboard/inspections/[id]/page.tsx"),
      "utf8",
    );
    expect(card).not.toMatch(/invoiceId/);
    const usage = page.match(/<CloseJobPrompt\b[\s\S]*?\/>/);
    // Positive control: the page really renders the card.
    expect(usage).not.toBeNull();
    expect(usage![0]).not.toMatch(/invoiceId/);
    // Every prop the page passes is one this test's base props also pass.
    const passed = [...usage![0].matchAll(/^\s*(\w+)=/gm)].map((m) => m[1]);
    expect(passed.length).toBeGreaterThan(0);
    for (const prop of passed) expect(Object.keys(baseProps)).toContain(prop);
  });

  it("Not yet dismiss hides the card without firing close", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        draft: { text: "draft", inspectionNumber: "NIR-1" },
        source: "ai",
      }),
    });

    render(<CloseJobPrompt {...baseProps} />);
    await waitFor(() =>
      expect(screen.getByLabelText(/Close summary draft/i)).toBeInTheDocument(),
    );

    fireEvent.click(screen.getByRole("button", { name: /Not yet/i }));
    expect(screen.queryByTestId("close-job-prompt")).not.toBeInTheDocument();
  });

  it("subscription gate (402) shows renewal message; user can still write manually", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 402,
      json: async () => ({ error: "Subscription required" }),
    });

    render(<CloseJobPrompt {...baseProps} />);
    await waitFor(() => {
      expect(
        screen.getByText(/active subscription is required/i),
      ).toBeInTheDocument();
    });
  });

  it("primary CTA opens confirm dialog; cancel closes without firing close", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        draft: { text: "draft", inspectionNumber: "NIR-1" },
        source: "ai",
      }),
    });

    render(<CloseJobPrompt {...baseProps} />);
    await waitFor(() => screen.getByLabelText(/Close summary draft/i));

    fireEvent.click(
      screen.getByRole("button", { name: /Looks right, close job/i }),
    );
    await waitFor(() => {
      // Dialog title is rendered with role="heading"; the prompt heading
      // is a <p>, so role-scoping disambiguates.
      expect(
        screen.getByRole("heading", {
          name: /Close inspection NIR-2026-05-0001\?/i,
        }),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: /Cancel/i }));
    expect(fetchMock).toHaveBeenCalledTimes(1); // only the initial draft fetch
  });

  it("confirm dialog fires POST /close and renders missing preconditions on 409", async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          draft: { text: "draft", inspectionNumber: "NIR-1" },
          source: "ai",
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: async () => ({
          error: "Preconditions not met",
          missing: ["invoice_paid", "report_sent"],
        }),
      });

    render(<CloseJobPrompt {...baseProps} />);
    await waitFor(() => screen.getByLabelText(/Close summary draft/i));

    fireEvent.click(
      screen.getByRole("button", { name: /Looks right, close job/i }),
    );
    await waitFor(() => screen.getByText(/Confirm close/i));
    fireEvent.click(screen.getByRole("button", { name: /Confirm close/i }));

    await waitFor(() => {
      expect(screen.getByTestId("missing-preconditions")).toBeInTheDocument();
    });
    expect(
      screen.getByText(/Invoice must be marked PAID/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Report must be COMPLETED/i),
    ).toBeInTheDocument();
  });

  it("shows the close guard's reasons on 409", async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          draft: { text: "draft", inspectionNumber: "NIR-1" },
          source: "ai",
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: async () => ({
          error: "Job can't be closed yet",
          missing: [],
          reasons: ["1 high or critical WHS incident is still open."],
        }),
      });

    render(<CloseJobPrompt {...baseProps} />);
    await waitFor(() => screen.getByLabelText(/Close summary draft/i));
    fireEvent.click(
      screen.getByRole("button", { name: /Looks right, close job/i }),
    );
    await waitFor(() => screen.getByText(/Confirm close/i));
    fireEvent.click(screen.getByRole("button", { name: /Confirm close/i }));

    await waitFor(() => {
      expect(screen.getByTestId("missing-preconditions")).toBeInTheDocument();
    });
    expect(
      screen.getByText(/1 high or critical WHS incident is still open/i),
    ).toBeInTheDocument();
  });

  const UNSIGNED =
    "Drying isn't certified: the drying goal hasn't been signed off. Complete and sign off drying before closing the job.";

  async function refusedForSignOff(signOffReply: { ok: boolean; status: number; json: () => Promise<unknown> }) {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ draft: { text: "draft", inspectionNumber: "NIR-1" }, source: "ai" }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: async () => ({ error: "Job can't be closed yet", missing: [], reasons: [UNSIGNED] }),
      })
      .mockResolvedValueOnce(signOffReply);
    render(<CloseJobPrompt {...baseProps} />);
    await waitFor(() => screen.getByLabelText(/Close summary draft/i));
    fireEvent.click(screen.getByRole("button", { name: /Looks right, close job/i }));
    await waitFor(() => screen.getByText(/Confirm close/i));
    fireEvent.click(screen.getByRole("button", { name: /Confirm close/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Sign off drying/i }));
  }

  it("offers 'Sign off drying' when that is what blocks closing, and signs off", async () => {
    await refusedForSignOff({
      ok: true,
      status: 200,
      json: async () => ({ status: "ACHIEVED", signedOffAt: "2026-12-17T00:00:00Z" }),
    });
    expect(await screen.findByText(/Drying signed off. You can close the job now./)).toBeInTheDocument();
    const [url, init] = fetchMock.mock.calls[2] as [string, { method: string; body: string }];
    expect(url).toBe(`/api/inspections/${baseProps.inspectionId}/drying-goal`);
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body)).toEqual({ signedOffBy: true });
    expect(screen.queryByRole("button", { name: /Sign off drying/i })).toBeNull();
  });

  it("a 200 IN_PROGRESS is not a sign-off", async () => {
    await refusedForSignOff({ ok: true, status: 200, json: async () => ({ status: "IN_PROGRESS" }) });
    expect(await screen.findByText(/wasn't signed off/)).toBeInTheDocument();
    expect(screen.queryByText(/You can close the job now/)).toBeNull();
    expect(screen.getByRole("button", { name: /Sign off drying/i })).toBeInTheDocument();
  });

  it("shows the server's reason when sign-off is refused (e.g. readings wet again)", async () => {
    await refusedForSignOff({
      ok: false,
      status: 409,
      json: async () => ({ error: { message: "1 current reading is above the drying goal, so drying can't be signed off." } }),
    });
    expect(await screen.findByText(/above the drying goal/)).toBeInTheDocument();
  });

  it("happy-path confirm fires onClosed callback", async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          draft: { text: "draft", inspectionNumber: "NIR-1" },
          source: "ai",
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ success: true, transitionId: "trans_1" }),
      });

    render(<CloseJobPrompt {...baseProps} />);
    await waitFor(() => screen.getByLabelText(/Close summary draft/i));

    fireEvent.click(
      screen.getByRole("button", { name: /Looks right, close job/i }),
    );
    await waitFor(() => screen.getByText(/Confirm close/i));
    fireEvent.click(screen.getByRole("button", { name: /Confirm close/i }));

    await waitFor(() => {
      expect(baseProps.onClosed).toHaveBeenCalledTimes(1);
    });
  });
});
