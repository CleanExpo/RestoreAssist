// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ load: vi.fn(), start: vi.fn(), certify: vi.fn() }));
vi.mock("@/lib/drying-goal/client", async (original) => ({
  ...(await original<typeof import("@/lib/drying-goal/client")>()),
  loadDryingGoal: api.load,
  startDryingGoal: api.start,
  certifyDryingGoal: api.certify,
}));

import DryingGoalPanel from "../DryingGoalPanel";

const open = {
  targetCategory: "Category 1",
  targetClass: "Class 2",
  startedAt: "2026-12-20T00:00:00.000Z",
  goalAchieved: false,
  goalAchievedAt: null,
  totalDryingDays: null,
  signedOffBy: null,
  signedOffAt: null,
};
const met = { ...open, goalAchieved: true, goalAchievedAt: "2026-12-24T00:00:00.000Z", totalDryingDays: 4 };
const signed = { ...met, signedOffBy: "u1", signedOffAt: "2026-12-24T00:00:00.000Z" };

const show = (areas: Array<{ category: string | null; class: string | null }> = []) =>
  render(<DryingGoalPanel inspectionId="job-1" areas={areas} />);
const certifyButton = () => screen.findByRole("button", { name: "Certify drying" });

beforeEach(() => vi.resetAllMocks());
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
    expect(await screen.findByText(/certified and signed off on 24 Dec 2026 after 4 day/)).toBeTruthy();
    expect(api.certify).toHaveBeenCalledTimes(1);
  });

  it("names the readings that are still wet", async () => {
    api.load.mockResolvedValue(open);
    api.certify.mockResolvedValue({
      status: "IN_PROGRESS",
      message: "1 reading(s) still above their drying goal. Continue drying.",
      failingReadings: [{ location: "Kitchen", surfaceType: "timber", moistureLevel: 30, target: 12 }],
    });
    show();
    const button = await certifyButton();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(button);
    expect(await screen.findByText(/Not certified/)).toBeTruthy();
    expect(screen.getByRole("listitem").textContent).toBe("Kitchen (timber): 30, goal 12");
    await waitFor(() => expect(button).toHaveProperty("disabled", true));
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

  it("says so when a goal was met with no sign-off", async () => {
    api.load.mockResolvedValue(met);
    show();
    expect((await screen.findByRole("alert")).textContent).toMatch(/without a sign-off/);
  });

  it("offers another try when loading fails", async () => {
    api.load.mockRejectedValueOnce(new Error("No connection.")).mockResolvedValue(open);
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await certifyButton();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
