// @vitest-environment jsdom
/** The list of trial businesses: what each state offers, and what Close sends. */
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CohortRow } from "@/lib/founding-trial/cohort";
import Cohort from "../Cohort";

const row = (over: Partial<CohortRow>): CohortRow => ({
  organizationId: "o1",
  businessName: "Made-up Restoration",
  ownerName: "Sam",
  ownerEmail: "sam@example.test",
  phone: null,
  timezone: "Australia/Perth",
  updatedAt: "2027-01-01T00:00:00.000Z",
  state: "on_track",
  stateText: "Gave feedback today",
  daysLeft: 40,
  // 30 March in Brisbane, still 29 March in Perth.
  endsAt: "2027-03-29T15:00:00.000Z",
  lastFeedbackAt: "2027-01-20T02:00:00.000Z",
  feedbackPaused: false,
  mayGiveExtraWeek: false,
  canReopen: false,
  jobs: 2,
  emailsSent: 1,
  feedback: [],
  ...over,
});

const fetchMock = vi.fn();
function serve(trials: CohortRow[]) {
  fetchMock.mockImplementation(async (_url: string, init?: RequestInit) =>
    Response.json({ data: init ? { ok: true, email: "sent" } : { trials, notStarted: [] } }),
  );
}

beforeEach(() => vi.stubGlobal("fetch", fetchMock.mockReset()));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Businesses on trial", () => {
  it("closes only what is on the screen, and warns first when it is early", async () => {
    serve([row({})]);
    render(<Cohort refreshKey={0} />);
    expect(await screen.findByText(/Trial ends 29 March/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close trial" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/are not due to be closed/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close trial and email them" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init)).toBe(true));
    const [, init] = fetchMock.mock.calls.find(([, i]) => i)!;
    expect(JSON.parse(init.body)).toEqual({
      organizationId: "o1",
      action: "close",
      early: true,
      seenFeedbackAt: "2027-01-20T02:00:00.000Z",
      seenUpdatedAt: "2027-01-01T00:00:00.000Z",
    });
    expect(await screen.findByText("Trial closed and the business was emailed.")).toBeInTheDocument();
  });

  it("offers the extra week when it may be given, whatever the state", async () => {
    serve([row({ state: "email_problem", mayGiveExtraWeek: true })]);
    render(<Cohort refreshKey={0} />);
    expect(await screen.findByRole("button", { name: "Give an extra week" })).toBeInTheDocument();
  });

  it("offers to reopen only a trial that can be", async () => {
    serve([row({ state: "closed" })]);
    render(<Cohort refreshKey={0} />);
    expect(await screen.findByText("Made-up Restoration")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reopen trial" })).toBeNull();
    cleanup();
    serve([row({ state: "closed", canReopen: true })]);
    render(<Cohort refreshKey={0} />);
    expect(await screen.findByRole("button", { name: "Reopen trial" })).toBeInTheDocument();
  });

  it("cannot turn emails back on for a business that turned them off", async () => {
    serve([row({ state: "emails_off" })]);
    render(<Cohort refreshKey={0} />);
    expect(await screen.findByText("Emails off")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /feedback emails/ })).toBeNull();
  });
});
