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

import { useState, type ComponentProps } from "react";
import DryingGoalPanel from "../DryingGoalPanel";
import { OutcomeUnknownError } from "@/lib/drying-goal/client";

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
  evidence: [],
};
const met = { ...open, goalAchieved: true, goalAchievedAt: "2026-12-24T00:00:00.000Z", totalDryingDays: 4 };
const signed = { ...met, signedOffBy: "u1", signedOffAt: "2026-12-24T00:00:00.000Z", signOffCurrent: true };
const signedDay = new Date(signed.signedOffAt).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric", timeZone: "Australia/Brisbane" });

type PanelProps = ComponentProps<typeof DryingGoalPanel>;

/** A page showing the "v1" readings, which loads the "v2" ones when asked. */
function PageWithPanel(props: Omit<PanelProps, "shownVersion" | "onOutOfDate">) {
  const [shown, setShown] = useState("v1");
  return <DryingGoalPanel {...props} shownVersion={shown} onOutOfDate={() => setShown("v2")} />;
}

const show = (areas: Array<{ category: string | null; class: string | null }> = []) =>
  render(<PageWithPanel inspectionId="job-1" areas={areas} />);
const certifyButton = () => screen.findByRole("button", { name: "Certify drying" });

beforeEach(() => {
  vi.resetAllMocks();
  queued.count = 0;
  queued.failed = false;
  queued.look.mockImplementation(async () => queued.count);
});
afterEach(cleanup);

describe("DryingGoalPanel", () => {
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
    api.certify.mockResolvedValue({ status: "ACHIEVED", message: "", failingReadings: [] });
    show();
    const button = await certifyButton();
    expect(button).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(button);
    expect(await screen.findByText(new RegExp(`Goal met on ${signedDay} after 4 day.*Certified and signed off on ${signedDay}`, "i"))).toBeTruthy();
    expect(api.certify.mock.calls).toEqual([["job-1", "v1"]]);
  });

  it("names the readings that are still wet", async () => {
    api.load.mockResolvedValue(open);
    api.certify.mockResolvedValue({
      status: "IN_PROGRESS",
      message: "1 reading(s) still above their drying goal. Continue drying.",
      failingReadings: [{ location: "Kitchen", surfaceType: "timber", depth: "Deep", floor: 1, mapX: 0.2, mapY: 0.5, moistureLevel: 30, target: 12 }],
      evidenceVersion: "v1",
    });
    show();
    const button = await certifyButton();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(button);
    expect(await screen.findByText(/Not certified/)).toBeTruthy();
    expect(screen.getByRole("listitem").textContent).toBe("Kitchen (timber, Deep, floor 1, pin 20% across and 50% down the plan): 30%, goal 12%");
    await waitFor(() => expect(button).toHaveProperty("disabled", true));
  });

  it("drops a still-wet list once the readings have moved on", async () => {
    api.load.mockResolvedValueOnce(open).mockResolvedValue({ ...open, evidenceVersion: "v2" });
    api.certify.mockResolvedValue({
      status: "IN_PROGRESS",
      message: "1 reading(s) still above their drying goal.",
      failingReadings: [{ location: "Hall", surfaceType: "timber", moistureLevel: 30, target: 12 }],
      evidenceVersion: "v1",
    });
    show();
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(await certifyButton());
    expect(await screen.findByText(/readings have changed since that check/)).toBeTruthy();
    expect(screen.queryByRole("listitem")).toBeNull();
  });

  it("holds the sign-off, asking once, until the page shows the readings being signed for", async () => {
    api.load.mockResolvedValue({ ...open, evidenceVersion: "v2" });
    const onOutOfDate = vi.fn();
    const panel = (shownVersion: string, readingsVersion = 0) => (
      <DryingGoalPanel
        inspectionId="job-1"
        areas={[]}
        readingsVersion={readingsVersion}
        shownVersion={shownVersion}
        onOutOfDate={onOutOfDate}
      />
    );
    const view = render(panel("v1"));
    await screen.findByText(/readings on this page are out of date/);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(await certifyButton()).toHaveProperty("disabled", true);
    view.rerender(panel("v1", 1));
    await certifyButton();
    expect(onOutOfDate).toHaveBeenCalledTimes(1);
    view.rerender(panel("v2", 1));
    fireEvent.click(screen.getByRole("checkbox"));
    expect(await certifyButton()).toHaveProperty("disabled", false);
  });

  it("never shows a sign-off beside readings it wasn't made on, and offers to refresh", async () => {
    api.load.mockResolvedValue(signed);
    const onOutOfDate = vi.fn();
    render(<DryingGoalPanel inspectionId="job-1" areas={[]} shownVersion="v2" onOutOfDate={onOutOfDate} />);
    fireEvent.click(await screen.findByRole("button", { name: "Show the latest readings" }));
    expect(onOutOfDate).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/Certified and signed off/)).toBeNull();
  });

  it("a goal met earlier and signed later shows both dates", async () => {
    api.load.mockResolvedValue({ ...signed, goalAchievedAt: "2026-12-22T00:00:00.000Z", totalDryingDays: 2 });
    show();
    expect((await screen.findByRole("status")).textContent).toMatch(
      new RegExp(`met on 22 Dec 2026 after 2 day.*signed off on ${signedDay}`),
    );
  });

  it("lists the readings being signed for, and why one can't be judged", async () => {
    const at = { depth: "Surface", floor: null, mapX: null, mapY: null, recordedAt: "2026-12-24T00:00:00.000Z" };
    api.load.mockResolvedValue({
      ...open,
      evidence: [
        { ...at, id: "a", kind: "reference", location: "Study", surfaceType: "timber", unit: "WME", moistureLevel: 12, goal: null, status: null },
        { ...at, id: "b", kind: "point", location: "Hall", surfaceType: "timber", unit: "WME", moistureLevel: 11, goal: 12, status: "dry" },
        { ...at, id: "c", kind: "point", location: "Den", surfaceType: "timber", unit: "PERCENT_MC", moistureLevel: 14, goal: 19, status: "unresolved" },
      ],
    });
    show();
    await certifyButton();
    const lines = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(lines[0]).toMatch(/^Study \(timber, Surface, WME\): 12% WME\. Read /);
    expect(lines[1]).toMatch(/^Hall .*11% WME, goal 12% WME, at goal\./);
    expect(lines[2]).toMatch(/^Den .*14% MC, needs a matching reference\./);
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

  it("holds the sign-off when the page can't say which readings it shows", async () => {
    api.load.mockResolvedValue(open);
    render(<DryingGoalPanel inspectionId="job-1" areas={[]} shownVersion={undefined} />);
    expect(await certifyButton()).toHaveProperty("disabled", true);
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
    view.rerender(<PageWithPanel inspectionId="job-2" areas={[]} />);
    expect(screen.queryByRole("button", { name: "Certify drying" })).toBeNull();
    expect(screen.getByText(/Loading the drying goal/)).toBeTruthy();
  });

  it("an older answer that arrives late never brings back a sign-off", async () => {
    let old!: (goal: unknown) => void;
    api.load
      .mockReturnValueOnce(new Promise((resolve) => (old = resolve)))
      .mockResolvedValue({ ...signed, signOffCurrent: false });
    const view = render(<PageWithPanel inspectionId="job-1" areas={[]} readingsVersion={0} />);
    view.rerender(<PageWithPanel inspectionId="job-1" areas={[]} readingsVersion={1} />);
    await screen.findByText(/readings have changed/);
    await act(async () => old(signed));
    expect(screen.getByText(/readings have changed/)).toBeTruthy();
    expect(screen.queryByText(/Certified and signed off/)).toBeNull();
  });

  it("a late answer about older readings is dropped", async () => {
    let answer!: (result: unknown) => void;
    api.load.mockResolvedValue(open);
    api.certify.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const view = render(<PageWithPanel inspectionId="job-1" areas={[]} readingsVersion={0} />);
    const button = await certifyButton();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(button);
    view.rerender(<PageWithPanel inspectionId="job-1" areas={[]} readingsVersion={1} />);
    await act(async () =>
      answer({ status: "IN_PROGRESS", message: "1 reading(s) still above.", failingReadings: [] }),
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
    const view = render(<PageWithPanel inspectionId="job-1" areas={[]} readingsVersion={0} />);
    await screen.findByText(/Certified and signed off/);
    view.rerender(<PageWithPanel inspectionId="job-1" areas={[]} readingsVersion={1} />);
    expect(screen.queryByText(/Certified and signed off/)).toBeNull();
  });

  it("asks for a new sign-off as soon as another reading is added", async () => {
    api.load.mockResolvedValueOnce(signed).mockResolvedValue({ ...signed, signOffCurrent: false });
    const view = render(<PageWithPanel inspectionId="job-1" areas={[]} readingsVersion={0} />);
    await screen.findByText(/Certified and signed off/);
    view.rerender(<PageWithPanel inspectionId="job-1" areas={[]} readingsVersion={1} />);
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
  const point = { id: "r1", kind: "point", location: "Hall", surfaceType: "timber", depth: "Surface", floor: null, mapX: null, mapY: null, moistureLevel: 10, unit: "WME", recordedAt, goal: 12, status: "dry" };
  api.load.mockResolvedValue({ ...open, evidence: [point] });
  show();
  expect((await screen.findByText(/Hall \(timber/)).textContent).toMatch(/Read 2 Nov 2026/);
});

it("asks for the page's readings again on return, even with no goal started", async () => {
  api.load.mockResolvedValue(null);
  const onOutOfDate = vi.fn();
  render(<DryingGoalPanel inspectionId="job-1" areas={[]} shownVersion="v1" onOutOfDate={onOutOfDate} />);
  await screen.findByRole("button", { name: "Start drying goal" });
  expect(onOutOfDate).not.toHaveBeenCalled();
  act(() => void window.dispatchEvent(new Event("focus")));
  await waitFor(() => expect(onOutOfDate).toHaveBeenCalled());
});
