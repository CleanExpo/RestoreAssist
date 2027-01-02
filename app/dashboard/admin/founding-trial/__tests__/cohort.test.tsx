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
  startedAt: "2026-12-29T00:00:00.000Z",
  state: "on_track",
  stateText: "Gave feedback today",
  daysLeft: 40,
  // 30 March in Brisbane, still 29 March in Perth.
  endsAt: "2027-03-29T15:00:00.000Z",
  lastFeedbackAt: "2027-01-20T02:00:00.000Z",
  feedbackPaused: false,
  emailsOff: false,
  mayGiveExtraWeek: false,
  canClose: true,
  canReopen: false,
  founderOwed: false,
  lastChanceInDoubt: false,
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
      ended: false,
      seenEndsAt: "2027-03-29T15:00:00.000Z",
      seenFeedbackAt: "2027-01-20T02:00:00.000Z",
      seenOwnerEmail: "sam@example.test",
      seenUpdatedAt: "2027-01-01T00:00:00.000Z",
    });
    expect(await screen.findByText("Trial closed and the business was emailed.")).toBeInTheDocument();
  });

  it("closes a trial that has run out, without calling it early or offering to reopen it", async () => {
    serve([row({ state: "ended", emailsOff: true })]);
    render(<Cohort refreshKey={0} />);
    const button = await screen.findByRole("button", { name: "Close trial" });
    expect(screen.queryByRole("button", { name: "Pause feedback emails" })).toBeNull();
    fireEvent.click(button);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(/turns off any free add-ons/);
    expect(dialog).toHaveTextContent(/They turned our emails off/);
    expect(dialog).not.toHaveTextContent(/not due to be closed|you can reopen/);
    const yes = within(dialog).getByRole("button", { name: "Close trial" });
    expect(await sentBy(() => fireEvent.click(yes))).toEqual({
      organizationId: "o1",
      action: "close",
      early: false,
      ended: true,
      seenEndsAt: "2027-03-29T15:00:00.000Z",
      seenFeedbackAt: "2027-01-20T02:00:00.000Z",
      seenOwnerEmail: "sam@example.test",
      seenUpdatedAt: "2027-01-01T00:00:00.000Z",
    });
  });

  it.each([
    ["they took a plan", { state: "subscribed", canClose: false }],
    ["the trial ran out", { state: "ended" }],
    ["it can no longer be closed", { canClose: false }],
    ["the trial was extended", { endsAt: "2027-04-29T15:00:00.000Z" }],
  ] as const)("shuts an open close box when %s", async (_why, change) => {
    serve([row({})]);
    const { rerender } = render(<Cohort refreshKey={0} />);
    fireEvent.click(await screen.findByRole("button", { name: "Close trial" }));
    await screen.findByRole("alertdialog");
    serve([row(change)]);
    rerender(<Cohort refreshKey={1} />);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByText(/This trial changed while the box was open/)).toBeInTheDocument();
  });

  it("says that no email went when their account changed first", async () => {
    serve([row({})]);
    render(<Cohort refreshKey={0} />);
    fireEvent.click(await screen.findByRole("button", { name: "Close trial" }));
    const dialog = await screen.findByRole("alertdialog");
    fetchMock.mockResolvedValueOnce(Response.json({ data: { ok: true, email: "changed" } }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Close trial and email them" }));
    expect(await screen.findByText(/their account has changed since, so no email was sent/)).toBeInTheDocument();
  });

  it("offers no close for a business that cannot be closed", async () => {
    serve([row({ state: "ended", canClose: false })]);
    render(<Cohort refreshKey={0} />);
    expect(await screen.findByText("Made-up Restoration")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close trial" })).toBeNull();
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

  /** What the page sent when a button was pressed. */
  const sentBy = async (press: () => void) => {
    fetchMock.mockClear();
    press();
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init)).toBe(true));
    return JSON.parse(fetchMock.mock.calls.find(([, init]) => init)![1].body);
  };

  it.each([
    [{ mayGiveExtraWeek: true }, "Give an extra week", "extra_week"],
    [{}, "Pause feedback emails", "pause_feedback"],
    [{ feedbackPaused: true }, "Resume feedback emails", "resume_feedback"],
    [{ state: "closed", canReopen: true }, "Reopen trial", "reopen"],
  ] as Array<[Partial<CohortRow>, string, string]>)("sends what the page was showing with %j", async (over, name, action) => {
    serve([row(over)]);
    render(<Cohort refreshKey={0} />);
    const button = await screen.findByRole("button", { name });
    expect(await sentBy(() => fireEvent.click(button))).toEqual({
      organizationId: "o1",
      action,
      seenUpdatedAt: "2027-01-01T00:00:00.000Z",
    });
  });

  it("turns emails on only once staff confirm that the business asked", async () => {
    serve([row({ state: "emails_off" })]);
    render(<Cohort refreshKey={0} />);
    fetchMock.mockClear();
    fireEvent.click(await screen.findByRole("button", { name: "They asked for emails again" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(within(dialog).getByText(/They will go to sam@example.test/)).toBeInTheDocument();
    const yes = within(dialog).getByRole("button", { name: "Yes, they asked" });
    expect(yes).toBeDisabled();
    fireEvent.click(within(dialog).getByLabelText("On the phone"));
    expect(await sentBy(() => fireEvent.click(yes))).toEqual({
      organizationId: "o1",
      action: "emails_on",
      askedBy: "phone",
      seenOwnerEmail: "sam@example.test",
      seenUpdatedAt: "2027-01-01T00:00:00.000Z",
    });
  });

  it("keeps what is typed while an earlier note is saving", async () => {
    serve([row({})]);
    render(<Cohort refreshKey={0} />);
    fireEvent.click(await screen.findByRole("button", { name: "Add feedback" }));
    const box = screen.getByLabelText("What they said");
    fireEvent.change(box, { target: { value: "First" } });
    let answer = (_: Response) => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (answer = resolve)));
    fireEvent.click(screen.getByRole("button", { name: "Save feedback" }));
    fireEvent.change(box, { target: { value: "First, and a second" } });
    answer(Response.json({ data: { ok: true } }));
    expect(await screen.findByText("Saved.")).toBeInTheDocument();
    expect(box).toHaveValue("First, and a second");
  });

  it("still warns about a note typed while saving, when a new trial starts meanwhile", async () => {
    serve([row({})]);
    render(<Cohort refreshKey={0} />);
    fireEvent.click(await screen.findByRole("button", { name: "Add feedback" }));
    const box = screen.getByLabelText("What they said");
    fireEvent.change(box, { target: { value: "First" } });
    let answer = (_: Response) => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (answer = resolve)));
    fireEvent.click(screen.getByRole("button", { name: "Save feedback" }));
    fireEvent.change(box, { target: { value: "First, and a second" } });
    serve([row({ startedAt: "2027-02-01T00:00:00.000Z" })]);
    answer(Response.json({ data: { ok: true } }));
    expect(await screen.findByText(/A new trial started while you were typing/)).toBeInTheDocument();
    expect(box).toHaveValue("First, and a second");
    // Once it is saved, the next note is simply about the trial that is running.
    fireEvent.click(screen.getByRole("button", { name: "Save for the new trial" }));
    await waitFor(() => expect(box).toHaveValue(""));
    fireEvent.change(box, { target: { value: "Third" } });
    expect(screen.queryByText(/A new trial started/)).toBeNull();
  });

  it.each([
    ["Close trial", { state: "decide" }],
    ["They asked for emails again", { state: "emails_off" }],
  ] as Array<[string, Partial<CohortRow>]>)("shuts an open %s box when the trial changes under it", async (name, over) => {
    serve([row(over)]);
    const { rerender } = render(<Cohort refreshKey={0} />);
    fireEvent.click(await screen.findByRole("button", { name }));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    // The same trial read again changes nothing.
    rerender(<Cohort refreshKey={1} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    serve([row({ ...over, ownerEmail: "new@example.test" })]);
    rerender(<Cohort refreshKey={2} />);
    expect(await screen.findByText(/changed while the box was open, so nothing was done/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(fetchMock.mock.calls.some(([, init]) => init)).toBe(false);
    // Opened again, it speaks for the trial as it is now.
    fireEvent.click(screen.getByRole("button", { name }));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    expect(screen.queryByText(/changed while the box was open/)).toBeNull();
    // Nor does the note outlive whatever they do next.
    serve([row({ ...over, updatedAt: "2027-02-02T00:00:00.000Z", mayGiveExtraWeek: true })]);
    rerender(<Cohort refreshKey={3} />);
    expect(await screen.findByText(/changed while the box was open/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add feedback" }));
    fireEvent.change(screen.getByLabelText("What they said"), { target: { value: "Rang them" } });
    fireEvent.click(screen.getByRole("button", { name: "Save feedback" }));
    expect(screen.queryByText(/changed while the box was open/)).toBeNull();
  });

  it("offers to turn emails on, and nothing about feedback emails, once a business has turned them off", async () => {
    serve([row({ state: "emails_off" })]);
    render(<Cohort refreshKey={0} />);
    expect(await screen.findByRole("button", { name: "They asked for emails again" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /feedback emails/ })).toBeNull();
    cleanup();
    serve([row({})]);
    render(<Cohort refreshKey={0} />);
    expect(await screen.findByRole("button", { name: "Pause feedback emails" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "They asked for emails again" })).toBeNull();
  });

  it("says which trial typed feedback is about", async () => {
    serve([row({})]);
    render(<Cohort refreshKey={0} />);
    fireEvent.click(await screen.findByRole("button", { name: "Add feedback" }));
    fireEvent.change(screen.getByLabelText("What they said"), { target: { value: "Needs a dark mode" } });
    expect(await sentBy(() => fireEvent.click(screen.getByRole("button", { name: "Save feedback" })))).toMatchObject({
      action: "add_feedback",
      startedAt: "2026-12-29T00:00:00.000Z",
      text: "Needs a dark mode",
    });
  });

  it("asks before old notes are saved for a trial that started while they were typed", async () => {
    serve([row({})]);
    const { rerender } = render(<Cohort refreshKey={0} />);
    fireEvent.click(await screen.findByRole("button", { name: "Add feedback" }));
    fireEvent.change(screen.getByLabelText("What they said"), { target: { value: "About the old trial" } });
    serve([row({ startedAt: "2027-02-01T00:00:00.000Z" })]);
    rerender(<Cohort refreshKey={1} />);
    expect(await screen.findByText(/A new trial started while you were typing/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save feedback" })).toBeNull();
    expect(await sentBy(() => fireEvent.click(screen.getByRole("button", { name: "Save for the new trial" })))).toMatchObject({
      startedAt: "2027-02-01T00:00:00.000Z",
      text: "About the old trial",
    });
  });

  it("warns that a trial ending in silence is not due to be closed", async () => {
    serve([row({ state: "ending", daysLeft: 3 })]);
    render(<Cohort refreshKey={0} />);
    fireEvent.click(await screen.findByRole("button", { name: "Close trial" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/not had their full two weeks/)).toBeInTheDocument();
    expect(await sentBy(() => fireEvent.click(within(dialog).getByRole("button", { name: "Close trial and email them" })))).toMatchObject({ early: true });
  });
});
