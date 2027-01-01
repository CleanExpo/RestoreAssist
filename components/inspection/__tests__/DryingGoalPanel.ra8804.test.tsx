// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ load: vi.fn(), start: vi.fn(), certify: vi.fn() }));
vi.mock("@/lib/drying-goal/client", async (original) => ({
  ...(await original<typeof import("@/lib/drying-goal/client")>()),
  loadDryingGoal: api.load,
  startDryingGoal: api.start,
  certifyDryingGoal: api.certify,
}));

const queued = vi.hoisted(() => ({
  count: 0 as number | null,
  failed: false,
  look: vi.fn<() => Promise<number | null>>(),
}));
vi.mock("@/lib/offline/use-queued-readings", () => ({ useQueuedReadings: () => ({ ...queued }) }));

const sync = vi.hoisted(() => ({ changed: () => {} }));
vi.mock("@/lib/offline/sync-status-event", async (original) => ({
  ...(await original<object>()),
  onSyncQueueChanged: (listen: () => void) => {
    sync.changed = listen;
    return () => {};
  },
}));

import DryingGoalPanel from "../DryingGoalPanel";
import { OutcomeUnknownError } from "@/lib/drying-goal/client";
import { OFFLINE_CONTEXT_EVENT, isSameSignIn, setOfflineSession } from "@/lib/offline/account-boundary";

const reading = (over: object) => ({
  id: "r", kind: "point", location: "Hall", room: null, surfaceType: "timber", depth: "Surface",
  floor: null, mapX: null, mapY: null, moistureLevel: 11, unit: "WME", recordedAt: "2026-12-24T00:00:00.000Z",
  goal: 12, basis: "reference", status: "at-goal", area: null, replaced: [], later: [], measuredAgainBy: null, ...over,
});

const open = {
  targetCategory: "Category 1",
  targetClass: "Class 2",
  startedAt: "2026-12-20T00:00:00.000Z",
  goalAchieved: false,
  goalAchievedAt: null,
  totalDryingDays: null,
  signedOffBy: null,
  signedOffAt: null,
  signOffCurrent: false,
  signOffUnproven: false,
  timeZone: "Australia/Brisbane",
  evidenceVersion: "v1",
  evidence: [reading({})],
  outstanding: [],
};
const met = { ...open, goalAchieved: true, goalAchievedAt: "2026-12-24T00:00:00.000Z", totalDryingDays: 4 };
const signed = { ...met, signedOffBy: "u1", signedOffAt: "2026-12-24T00:00:00.000Z", signOffCurrent: true };
const signedDay = new Date(signed.signedOffAt).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric", timeZone: "Australia/Brisbane" });

const show = (areas: Array<{ category: string | null; class: string | null }> = []) =>
  render(<DryingGoalPanel inspectionId="job-1" areas={areas} />);
const certifyButton = () => screen.findByRole("button", { name: "Certify drying" });

beforeEach(() => {
  vi.resetAllMocks();
  queued.count = 0;
  queued.failed = false;
  queued.look.mockImplementation(async () => queued.count);
});
afterEach(cleanup);

describe("DryingGoalPanel", () => {
  it("can't be signed with no point measured, and links to the form that marks readings", async () => {
    api.load.mockResolvedValue({ ...open, evidence: [reading({ kind: "reference", status: null, goal: null, basis: null })] });
    show();
    await certifyButton();
    expect(screen.getByRole("checkbox")).toHaveProperty("disabled", true);
    expect(screen.getByRole("link", { name: "add a reading" }).getAttribute("href")).toBe("/dashboard/inspections/job-1/field#readings");
  });

  it("starts a goal only once a category and class are chosen", async () => {
    api.load.mockResolvedValueOnce(null).mockResolvedValue(open);
    show();
    const start = await screen.findByRole("button", { name: "Start drying goal" });
    expect(start).toHaveProperty("disabled", true);
    fireEvent.change(screen.getByLabelText("Water category"), { target: { value: "Category 1" } });
    expect(start).toHaveProperty("disabled", true);
    fireEvent.change(screen.getByLabelText("Drying class"), { target: { value: "Class 2" } });
    fireEvent.click(start);
    await certifyButton();
    expect(api.start).toHaveBeenCalledWith("job-1", { targetCategory: "Category 1", targetClass: "Class 2" });
  });

  it("fills in the category and class the job's areas agree on", async () => {
    api.load.mockResolvedValue(null);
    show([{ category: "Category 3", class: "Class 4" }]);
    expect(await screen.findByLabelText("Water category")).toHaveProperty("value", "Category 3");
    expect(screen.getByLabelText("Drying class")).toHaveProperty("value", "Class 4");
  });

  it("needs the person's confirmation, then shows the sign-off", async () => {
    api.load.mockResolvedValueOnce(open).mockResolvedValue(signed);
    api.certify.mockResolvedValue({ status: "ACHIEVED", message: "" });
    show();
    const button = await certifyButton();
    expect(button).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(button);
    expect(await screen.findByText(new RegExp(`Goal met on ${signedDay} after 4 day.*Certified and signed off on ${signedDay}`, "i"))).toBeTruthy();
    expect(api.certify.mock.calls).toEqual([["job-1", "v1", {}, expect.anything()]]);
  });

  it("says what is outstanding, and holds the sign-off while a point is wet", async () => {
    api.load.mockResolvedValue({
      ...open,
      evidence: [reading({ status: "above-goal", moistureLevel: 30 })],
      outstanding: ["1 reading(s) still above their drying goal."],
    });
    show();
    expect(await certifyButton()).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(await certifyButton()).toHaveProperty("disabled", true);
    expect(screen.getByText("1 reading(s) still above their drying goal.")).toBeTruthy();
    expect(screen.queryByLabelText(/measured again/)).toBeNull();
  });

  it("asks which later reading measured a wet point again, and sends the answer", async () => {
    const wet = reading({ id: "wet", status: "above-goal", moistureLevel: 30, mapX: 0.2, mapY: 0.5, later: ["dry"] });
    const evidence = [wet, reading({ id: "dry" }), reading({ id: "other", location: "Den" })];
    api.load.mockResolvedValue({ ...open, evidence });
    api.certify.mockResolvedValue({ status: "IN_PROGRESS", message: "Changed.", evidenceVersion: "v1" });
    show();
    const answer = await screen.findByLabelText("Was this exact point measured again?");
    expect([...answer.querySelectorAll("option")].map((o) => o.getAttribute("value"))).toEqual(["", "dry"]);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(await certifyButton()).toHaveProperty("disabled", true);

    fireEvent.change(answer, { target: { value: "dry" } });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(await certifyButton());
    await waitFor(() => expect(api.certify.mock.calls).toEqual([["job-1", "v1", { wet: "dry" }, expect.anything()]]));
    // Taking the answer back takes the tick with it.
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.change(answer, { target: { value: "" } });
    expect(await certifyButton()).toHaveProperty("disabled", true);
  });

  it("locks the answers and the tick while the sign-off is being sent", async () => {
    const wet = reading({ id: "wet", status: "above-goal", moistureLevel: 30, later: ["dry"] });
    api.load.mockResolvedValue({ ...open, evidence: [wet, reading({ id: "dry" })] });
    api.certify.mockResolvedValue({ status: "IN_PROGRESS", message: "Old answers.", evidenceVersion: "v1" });
    let looked = (_waiting: number) => {};
    queued.look.mockReturnValue(new Promise<number>((resolve) => (looked = resolve)));
    show();
    const answer = await screen.findByLabelText("Was this exact point measured again?");
    fireEvent.change(answer, { target: { value: "dry" } });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(await certifyButton());
    expect(answer).toHaveProperty("disabled", true);
    expect(screen.getByRole("checkbox")).toHaveProperty("disabled", true);
    looked(0);
    // A refusal was about the old answers, so changing one clears it.
    expect(await screen.findByText(/Old answers/)).toBeTruthy();
    await waitFor(() => expect(answer).toHaveProperty("disabled", false));
    fireEvent.change(answer, { target: { value: "" } });
    expect(screen.queryByText(/Old answers/)).toBeNull();
  });

  it("someone else signing in on this device starts the answers and the tick again", async () => {
    setOfflineSession("a");
    const wet = reading({ id: "wet", status: "above-goal", moistureLevel: 30, later: ["dry"] });
    api.load.mockResolvedValue({ ...open, evidence: [wet, reading({ id: "dry" })] });
    let looked = (_waiting: number) => {};
    queued.look.mockReturnValue(new Promise<number>((resolve) => (looked = resolve)));
    api.certify.mockResolvedValue({ status: "ACHIEVED", message: "" });
    show();
    const answer = () => screen.findByLabelText("Was this exact point measured again?");
    fireEvent.change(await answer(), { target: { value: "dry" } });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(await certifyButton());
    act(() => setOfflineSession("b"));
    await act(async () => looked(0));
    // What was already on its way still belongs to the first person, so it is refused.
    await waitFor(() => expect(api.certify).toHaveBeenCalled());
    expect(isSameSignIn(api.certify.mock.calls[0][3])).toBe(false);
    expect(await answer()).toHaveProperty("value", "");
    expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("false");
    expect(await certifyButton()).toHaveProperty("disabled", true);
  });

  it("a tick alone goes too when someone else signs in", async () => {
    setOfflineSession("a");
    api.load.mockResolvedValue(open);
    show();
    fireEvent.click(await screen.findByRole("checkbox"));
    act(() => setOfflineSession("b"));
    expect((await screen.findByRole("checkbox")).getAttribute("aria-checked")).toBe("false");
    expect(await certifyButton()).toHaveProperty("disabled", true);
    // The same person's connection being checked again changes nothing.
    fireEvent.click(screen.getByRole("checkbox"));
    act(() => void window.dispatchEvent(new Event(OFFLINE_CONTEXT_EVENT)));
    expect(await certifyButton()).toHaveProperty("disabled", false);
  });

  it("drops a connection error once the goal has loaded again", async () => {
    api.load.mockRejectedValueOnce(new Error("No connection.")).mockResolvedValue(open);
    show();
    await screen.findByRole("alert");
    act(() => sync.changed());
    await certifyButton();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("forgets the answers when the readings change", async () => {
    const evidence = [reading({ id: "wet", status: "above-goal", later: ["dry"] }), reading({ id: "dry" })];
    api.load.mockResolvedValueOnce({ ...open, evidence }).mockResolvedValue({ ...open, evidence });
    show();
    fireEvent.change(await screen.findByLabelText(/measured again/), { target: { value: "dry" } });
    api.load.mockResolvedValue({ ...open, evidence, evidenceVersion: "v2" });
    fireEvent.focus(window);
    await waitFor(() => expect(screen.getByLabelText(/measured again/)).toHaveProperty("value", ""));
  });

  it("an answer kept from an earlier sign-off has to be given again", async () => {
    api.load.mockResolvedValue({
      ...signed,
      signOffCurrent: false,
      evidence: [reading({ id: "wet", status: "measured-again", later: ["dry"], measuredAgainBy: "dry" }), reading({ id: "dry" })],
    });
    show();
    expect(await screen.findByLabelText(/measured again/)).toHaveProperty("value", "");
    fireEvent.click(screen.getByRole("checkbox"));
    expect(await certifyButton()).toHaveProperty("disabled", true);
  });

  it("reads the goal again whenever this device's queue changes, even from none to none", async () => {
    api.load.mockResolvedValueOnce(signed).mockResolvedValue(signed);
    show();
    await screen.findByText(/Certified and signed off/);
    api.load.mockResolvedValue({ ...signed, signOffCurrent: false });
    await act(async () => sync.changed());
    expect(await screen.findByText(/readings have changed/)).toBeTruthy();
  });

  it("hides an old sign-off while a queue change is being checked", async () => {
    api.load.mockResolvedValue(signed);
    show();
    await screen.findByText(/Certified and signed off/);
    api.load.mockReturnValue(new Promise(() => {}));
    await act(async () => sync.changed());
    expect(screen.queryByText(/Certified and signed off/)).toBeNull();
  });

  it("can't be signed while a reading on this page is still being sent", async () => {
    api.load.mockResolvedValue(open);
    const panel = (savingReading: boolean) => <DryingGoalPanel inspectionId="job-1" areas={[]} savingReading={savingReading} />;
    const { rerender } = render(panel(false));
    fireEvent.click(await screen.findByRole("checkbox"));
    // The send starts while the device's queue is being looked at.
    let answer = (_waiting: number) => {};
    queued.look.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    fireEvent.click(await certifyButton());
    rerender(panel(true));
    await act(async () => answer(0));
    expect(api.certify).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox")).toHaveProperty("disabled", true);
    expect(screen.getByText(/A moisture reading is being saved/)).toBeTruthy();
    rerender(panel(false));
    expect(screen.getByRole("checkbox")).toHaveProperty("disabled", false);
  });

  it("names the wet readings a later one stands in for", async () => {
    const evidence = [reading({ replaced: [{ id: "w", moistureLevel: 30, unit: "WME", recordedAt: "2026-12-20T00:00:00.000Z" }] })];
    api.load.mockResolvedValue({ ...open, evidence });
    show();
    expect((await screen.findByText(/Signing says this is the same point as/)).textContent).toContain("30% WME read 20 Dec 2026");
  });

  it("drops a refusal once the readings have moved on", async () => {
    api.load.mockResolvedValue(open);
    api.certify.mockImplementation(async () => {
      api.load.mockResolvedValue({ ...open, evidenceVersion: "v2" });
      return { status: "IN_PROGRESS", message: "Still above.", evidenceVersion: "v1" };
    });
    show();
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(await certifyButton());
    expect(await screen.findByText(/readings have changed since that check/)).toBeTruthy();
    expect(screen.queryByText(/Still above/)).toBeNull();
  });

  it("a goal met earlier and signed later shows both dates", async () => {
    api.load.mockResolvedValue({ ...signed, goalAchievedAt: "2026-12-22T00:00:00.000Z", totalDryingDays: 2 });
    show();
    expect((await screen.findByRole("status")).textContent).toMatch(
      new RegExp(`met on 22 Dec 2026 after 2 day.*signed off on ${signedDay}`),
    );
  });

  it("lists the readings being signed for, with what each was held to", async () => {
    api.load.mockResolvedValue({
      ...open,
      evidence: [
        reading({ id: "a", kind: "reference", location: "Study", moistureLevel: 12, goal: null, basis: null, status: null }),
        reading({ id: "b", room: "Lounge", floor: 1, mapX: 0.2, mapY: 0.5 }),
        reading({ id: "c", location: "Den", unit: "PERCENT_MC", moistureLevel: 14, goal: null, basis: null, status: "not-compared" }),
      ],
    });
    show();
    expect(await certifyButton()).toHaveProperty("disabled", true);
    const lines = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(lines[0]).toMatch(/^Study \(timber, Surface\): 12% WME\. Read 24 Dec 2026/);
    expect(lines[1]).toMatch(/^Hall \(Lounge, timber, Surface, floor 1, pin 20% across and 50% down the plan\): 11% WME, goal 12% from the reference, at goal\./);
    expect(lines[2]).toMatch(/^Den .*14% MC, nothing to compare it with yet\./);
  });

  it.each([[2, /2 moisture readings are saved on this device/], [null, null]])(
    "holds the sign-off while %s readings wait on this device",
    async (count, says) => {
      queued.count = count;
      api.load.mockResolvedValue(open);
      show();
      const button = await certifyButton();
      fireEvent.click(screen.getByRole("checkbox"));
      expect(button).toHaveProperty("disabled", true);
      if (says) expect(screen.getByText(says)).toBeTruthy();
    },
  );

  it("holds the sign-off, says why and offers another look when this device can't be checked", async () => {
    queued.count = null;
    queued.failed = true;
    api.load.mockResolvedValue(open);
    show();
    expect(await certifyButton()).toHaveProperty("disabled", true);
    expect(screen.getByText(/couldn't check whether it is still holding/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(queued.look).toHaveBeenCalled();
  });

  it("looks at this device once more before it signs", async () => {
    api.load.mockResolvedValue(open);
    queued.look.mockResolvedValue(1);
    show();
    const button = await certifyButton();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("false"));
    expect(queued.look).toHaveBeenCalled();
    expect(api.certify).not.toHaveBeenCalled();
  });

  it("says beside a signed goal that readings are still waiting, and calls it an earlier sign-off", async () => {
    queued.count = 2;
    api.load.mockResolvedValue(signed);
    show();
    expect(await screen.findByText(/2 moisture readings are saved on this device/)).toBeTruthy();
    expect(screen.getByText(/^Earlier sign-off.*Certified and signed off/)).toBeTruthy();
  });

  it("shows the server's refusal", async () => {
    api.load.mockResolvedValue(open);
    api.certify.mockRejectedValue(new Error("The job owner or a manager certifies the drying goal."));
    show();
    const button = await certifyButton();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(button);
    expect((await screen.findByRole("alert")).textContent).toMatch(/job owner or a manager/);
  });

  it("drops a refusal once someone else's sign-off is showing", async () => {
    api.load.mockResolvedValue(open);
    api.certify.mockRejectedValue(new Error("The job owner or a manager certifies the drying goal."));
    show();
    const button = await certifyButton();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(button);
    await screen.findByRole("alert");
    // Coming back while still unsigned keeps the reason on screen.
    const before = api.load.mock.calls.length;
    await act(async () => void window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(api.load.mock.calls.length).toBe(before + 1));
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
    expect(screen.getByRole("alert")).toBeTruthy();
    api.load.mockResolvedValue(signed);
    await act(async () => void window.dispatchEvent(new Event("focus")));
    expect(await screen.findByText(/Certified and signed off/i)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the choices and shows why when the job is finished (RA-7968)", async () => {
    const real = await vi.importActual<typeof import("@/lib/drying-goal/client")>("@/lib/drying-goal/client");
    api.start.mockImplementation(real.startDryingGoal);
    api.load.mockResolvedValue(null);
    const refused = "This job is finished, so nothing can be added.";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error: { code: "JOB_FINISHED", message: refused } }, { status: 423 })),
    );
    show([{ category: "Category 3", class: "Class 4" }]);
    fireEvent.click(await screen.findByRole("button", { name: "Start drying goal" }));
    expect((await screen.findByRole("alert")).textContent).toBe(refused);
    expect(screen.getByLabelText("Water category")).toHaveProperty("value", "Category 3");
    expect(screen.getByLabelText("Drying class")).toHaveProperty("value", "Class 4");
    vi.unstubAllGlobals();
  });

  it.each([
    ["was met with no sign-off", met, /without a sign-off/],
    ["was signed before readings were kept", { ...signed, signOffCurrent: false, signOffUnproven: true }, /before we kept a record of the readings/],
    ["was signed on older readings", { ...signed, signOffCurrent: false }, /readings have changed since drying was signed off/],
  ])("offers the sign-off when a goal %s", async (_what, goal, says) => {
    api.load.mockResolvedValue(goal);
    show();
    expect((await screen.findByRole("status")).textContent).toMatch(says);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(await certifyButton()).toHaveProperty("disabled", false);
  });

  it("starts again with nothing ticked when the job changes", async () => {
    api.load.mockResolvedValue(open);
    const view = show();
    await certifyButton();
    fireEvent.click(screen.getByRole("checkbox"));
    api.load.mockReturnValue(new Promise(() => {}));
    view.rerender(<DryingGoalPanel inspectionId="job-2" areas={[]} />);
    expect(screen.queryByRole("button", { name: "Certify drying" })).toBeNull();
    expect(screen.getByText(/Loading the drying goal/)).toBeTruthy();
  });

  it("an older answer that arrives late never brings back a sign-off", async () => {
    let old!: (goal: unknown) => void;
    api.load
      .mockReturnValueOnce(new Promise((resolve) => (old = resolve)))
      .mockResolvedValue({ ...signed, signOffCurrent: false });
    const view = render(<DryingGoalPanel inspectionId="job-1" areas={[]} readingsVersion={0} />);
    view.rerender(<DryingGoalPanel inspectionId="job-1" areas={[]} readingsVersion={1} />);
    await screen.findByText(/readings have changed/);
    await act(async () => old(signed));
    expect(screen.getByText(/readings have changed/)).toBeTruthy();
    expect(screen.queryByText(/Certified and signed off/)).toBeNull();
  });

  it("a late answer about older readings is dropped", async () => {
    let answer!: (result: unknown) => void;
    api.load.mockResolvedValue(open);
    api.certify.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const view = render(<DryingGoalPanel inspectionId="job-1" areas={[]} readingsVersion={0} />);
    const button = await certifyButton();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(button);
    view.rerender(<DryingGoalPanel inspectionId="job-1" areas={[]} readingsVersion={1} />);
    await act(async () =>
      answer({ status: "IN_PROGRESS", message: "1 reading(s) still above." }),
    );
    expect(await certifyButton()).toBeTruthy();
    expect(screen.queryByText(/Not certified/)).toBeNull();
  });

  it.each([
    ["start", null, open, "Certify drying"],
    ["sign off", open, signed, null],
  ])("when someone else got in first to %s, it shows their result", async (_what, before, after, button) => {
    api.load.mockResolvedValueOnce(before).mockResolvedValue(after);
    api.start.mockRejectedValue(new Error("Drying goal already initialised for this inspection."));
    api.certify.mockRejectedValue(new Error("Drying goal not found or already certified"));
    show([{ category: "Category 1", class: "Class 2" }]);
    if (button) fireEvent.click(await screen.findByRole("button", { name: "Start drying goal" }));
    else {
      await certifyButton();
      fireEvent.click(screen.getByRole("checkbox"));
      fireEvent.click(await certifyButton());
    }
    if (button) await certifyButton();
    else expect(await screen.findByText(/Certified and signed off/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("looks again when the person comes back, hiding the sign-off meanwhile", async () => {
    let fresh!: (goal: unknown) => void;
    api.load
      .mockResolvedValueOnce(signed)
      .mockReturnValueOnce(new Promise((resolve) => (fresh = resolve)));
    show();
    await screen.findByText(/Certified and signed off/);
    fireEvent.focus(window);
    await waitFor(() => expect(screen.queryByText(/Certified and signed off/)).toBeNull());
    await act(async () => fresh({ ...signed, signOffCurrent: false, evidenceVersion: "v2" }));
    expect(screen.getByText(/readings have changed/)).toBeTruthy();
  });

  it("clears the tick when the readings behind it have changed", async () => {
    api.load.mockResolvedValueOnce(open).mockResolvedValue({ ...open, evidenceVersion: "v2" });
    show();
    await certifyButton();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.focus(window);
    await waitFor(async () => expect(await certifyButton()).toHaveProperty("disabled", true));
  });

  it("hides the sign-off while the readings are checked again", async () => {
    api.load.mockResolvedValueOnce(signed).mockReturnValue(new Promise(() => {}));
    const view = render(<DryingGoalPanel inspectionId="job-1" areas={[]} readingsVersion={0} />);
    await screen.findByText(/Certified and signed off/);
    view.rerender(<DryingGoalPanel inspectionId="job-1" areas={[]} readingsVersion={1} />);
    expect(screen.queryByText(/Certified and signed off/)).toBeNull();
  });

  it("asks for a new sign-off as soon as another reading is added", async () => {
    api.load.mockResolvedValueOnce(signed).mockResolvedValue({ ...signed, signOffCurrent: false });
    const view = render(<DryingGoalPanel inspectionId="job-1" areas={[]} readingsVersion={0} />);
    await screen.findByText(/Certified and signed off/);
    view.rerender(<DryingGoalPanel inspectionId="job-1" areas={[]} readingsVersion={1} />);
    expect(await screen.findByText(/readings have changed/)).toBeTruthy();
  });

  it.each([
    ["was recorded, it shows the sign-off", signed, false],
    ["was not recorded, it says to check", open, true],
  ])("when the answer is lost and the sign-off %s", async (_what, after, warns) => {
    api.load.mockResolvedValueOnce(open).mockResolvedValue(after);
    api.certify.mockRejectedValue(new OutcomeUnknownError());
    show();
    const button = await certifyButton();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(button);
    if (warns) expect((await screen.findByRole("alert")).textContent).toMatch(/may have been saved/);
    else {
      expect(await screen.findByText(/Certified and signed off/)).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
    }
  });

  it("offers another try when loading fails", async () => {
    api.load.mockRejectedValueOnce(new Error("No connection.")).mockResolvedValue(open);
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await certifyButton();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

it("dates the evidence where the business works, not on this device", async () => {
  // 00:30 on 2 November in Brisbane; still 1 November in Perth and UTC.
  const recordedAt = "2026-11-01T14:30:00.000Z";
  api.load.mockResolvedValue({ ...open, evidence: [reading({ recordedAt })] });
  show();
  expect((await screen.findByText(/Hall \(timber/)).textContent).toMatch(/Read 2 Nov 2026, 12:30.am/i);
});
