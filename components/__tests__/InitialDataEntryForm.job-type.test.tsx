// @vitest-environment jsdom
/**
 * RA-8899 PR2 (spec §28.2, §28.5 criterion 5): the New Report wizard asks for
 * the job type first, and a Trauma / Biohazard job never carries water data.
 */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const push = vi.hoisted(() => vi.fn());
vi.mock("react-hot-toast", () => ({
  default: Object.assign(vi.fn(), {
    success: vi.fn(), error: vi.fn(), loading: vi.fn(), dismiss: vi.fn(),
  }),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "u1", role: "ADMIN" } } }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: vi.fn() }),
}));
vi.mock("@/lib/capacitor", () => ({ isCapacitorIOS: () => false }));

import InitialDataEntryForm from "@/components/InitialDataEntryForm";
import { CLAIM_PROFILES } from "@/lib/claims/claim-profiles";

const entryBodies: Record<string, unknown>[] = [];
let recoveryAnswer: Record<string, unknown> = { state: "missing" };
function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}
beforeEach(() => {
  entryBodies.length = 0;
  recoveryAnswer = { state: "missing" };
  sessionStorage.clear();
  push.mockReset();
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url === "/api/reports/initial-entry" && init?.method === undefined) {
      return jsonResponse(recoveryAnswer);
    }
    if (url === "/api/reports/initial-entry") {
      entryBodies.push(JSON.parse(String(init?.body)));
      return jsonResponse({ report: { id: "r1" } });
    }
    if (url.includes("/api/user/quick-fill-credits")) return jsonResponse({ hasUnlimited: true, creditsRemaining: 0 });
    return jsonResponse({});
  }));
});
afterEach(() => vi.unstubAllGlobals());

const filled = { clientName: "Synthetic Client", propertyAddress: "1 Test Street", propertyPostcode: "4000" };
const offered = CLAIM_PROFILES.filter((p) => p.offeredInNewReport);
const water = offered.find((p) => p.id === "WATER")!;
const biohazard = offered.find((p) => p.id === "BIOHAZARD")!;

const next = () => act(async () => fireEvent.click(screen.getByRole("button", { name: "Next" })));
const pick = (label: string) => act(async () => fireEvent.click(screen.getByRole("radio", { name: label })));
const stepNav = () => screen.getByRole("navigation", { name: "Report steps" });
const pill = (title: string) => within(stepNav()).getByRole("button", { name: new RegExp(title) });
const pillTitles = () => within(stepNav()).getAllByRole("button").map((b) => b.textContent ?? "");

async function addMoistureReading(container: HTMLElement) {
  expect(screen.getByRole("heading", { name: "NIR Inspection Data" })).toBeInTheDocument();
  fireEvent.change(container.querySelector('input[placeholder="Room/Zone"]')!, { target: { value: "Lounge wall" } });
  const box = screen.getByRole("heading", { name: /Moisture Readings/ }).parentElement!;
  await act(async () => fireEvent.click(within(box).getByRole("button", { name: "Add" })));
}
async function saveFromLastStep() {
  for (let i = 0; i < 14 && !screen.queryByRole("button", { name: /Save & Continue/ }); i++) await next();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /Save & Continue/ })));
  expect(entryBodies).toHaveLength(1);
  return entryBodies[0];
}

describe("RA-8899 PR2: the job type step", () => {
  it("is first, required, has no default and offers exactly the offered profiles", async () => {
    render(<InitialDataEntryForm initialData={filled} />);
    expect(screen.getByRole("heading", { name: "Job type" })).toBeInTheDocument();
    const radios = screen.getAllByRole("radio");
    expect(radios.map((r) => r.getAttribute("aria-label") ?? (r as HTMLInputElement).labels?.[0]?.textContent))
      .toEqual(offered.map((p) => p.label));
    expect(offered.map((p) => p.id)).toEqual(["WATER", "BIOHAZARD"]);
    expect(radios.every((r) => !(r as HTMLInputElement).checked)).toBe(true);
    expect(pillTitles()[0]).toMatch(/Job type/);

    await next();
    expect(screen.getByRole("heading", { name: "Job type" })).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("Enter client's full name")).toBeNull();

    await pick(water.label);
    await next();
    expect(screen.queryByRole("heading", { name: "Job type" })).toBeNull();
    expect(screen.getByPlaceholderText("Enter client's full name")).toBeInTheDocument();
  });

  it("refuses a save with no job type and sends nothing", async () => {
    const { container } = render(<InitialDataEntryForm initialData={filled} />);
    await act(async () => fireEvent.submit(container.querySelector("form")!));
    expect(entryBodies).toHaveLength(0);
    expect(screen.getByRole("heading", { name: "Job type" })).toBeInTheDocument();
  });

  it("Biohazard hides the water-only steps and submits no water data", async () => {
    render(<InitialDataEntryForm initialData={filled} />);
    await pick(water.label);
    expect(pillTitles().some((t) => t.includes("NIR Inspection Data"))).toBe(true);
    expect(pillTitles().some((t) => t.includes("Equipment & Tools"))).toBe(true);
    await pick(biohazard.label);
    expect(pillTitles().some((t) => t.includes("NIR Inspection Data"))).toBe(false);
    expect(pillTitles().some((t) => t.includes("Equipment & Tools"))).toBe(false);
    const body = await saveFromLastStep();
    expect(body.jobType).toBe("BIOHAZARD");
    expect(body.nirData).toBeNull();
    expect(body.equipmentData).toBeNull();
  });

  it("positive control: the Water path submits its moisture reading", async () => {
    const { container } = render(<InitialDataEntryForm initialData={filled} />);
    await pick(water.label);
    for (let i = 0; i < 8; i++) await next();
    await addMoistureReading(container);
    const body = await saveFromLastStep();
    expect(body.jobType).toBe("WATER");
    expect((body.nirData as { moistureReadings: unknown[] }).moistureReadings).toHaveLength(1);
  });

  it("switching Water to Biohazard after a reading drops it, and moves no tick onto another step", async () => {
    const { container } = render(<InitialDataEntryForm initialData={filled} />);
    await pick(water.label);
    for (let i = 0; i < 8; i++) await next();
    await addMoistureReading(container);
    await next(); // on Hazard Profile, which is not completed
    expect(screen.getByRole("heading", { name: "Hazard Profile" })).toBeInTheDocument();

    await act(async () => fireEvent.click(pill("Job type")));
    await pick(biohazard.label);
    expect(pill("Hazard Profile")).not.toHaveAttribute("data-step-state", "completed");
    expect(pill("Technician Report")).toHaveAttribute("data-step-state", "completed");

    const body = await saveFromLastStep();
    expect(body.jobType).toBe("BIOHAZARD");
    expect(body.nirData).toBeNull();
    expect(body.equipmentData).toBeNull();
  });

  // Codex discovery P2: a tick means the step was finished, never only that it
  // sits before the current one.
  it("jumping ahead does not tick the steps that were skipped", async () => {
    render(<InitialDataEntryForm initialData={filled} />);
    await pick(water.label);
    await next();
    await act(async () => fireEvent.click(pill("Hazard Profile")));
    expect(screen.getByRole("heading", { name: "Hazard Profile" })).toBeInTheDocument();
    expect(pill("Job type")).toHaveAttribute("data-step-state", "completed");
    expect(pill("NIR Inspection Data")).not.toHaveAttribute("data-step-state", "completed");
  });

  it("a prefilled job type is preselected and can be changed", async () => {
    render(<InitialDataEntryForm initialData={{ ...filled, jobType: "BIOHAZARD" }} />);
    expect(screen.getByRole("radio", { name: biohazard.label })).toBeChecked();
    expect(pillTitles().some((t) => t.includes("NIR Inspection Data"))).toBe(false);
    await pick(water.label);
    expect(screen.getByRole("radio", { name: water.label })).toBeChecked();
    expect(pillTitles().some((t) => t.includes("NIR Inspection Data"))).toBe(true);
  });

  it("after a Biohazard save, Review opens the saved report instead of the report-type choice", async () => {
    render(<InitialDataEntryForm initialData={filled} />);
    await pick(biohazard.label);
    await saveFromLastStep();
    expect(await screen.findByText("Review All Data")).toBeInTheDocument();
    expect(screen.getByText(/not available for Trauma \/ Biohazard jobs yet\. The job is saved\./)).toBeInTheDocument();
    await act(async () => fireEvent.click(pill("Job type")));
    expect(screen.getByRole("radio", { name: biohazard.label })).toBeDisabled();
    expect(screen.getByRole("radio", { name: water.label })).toBeDisabled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Open the saved job/ })));
    expect(push).toHaveBeenCalledWith("/dashboard/reports/r1");
    expect(screen.queryByText("Select Report Type")).toBeNull();
  });

  it("after a Water save, Review still leads to the report-type choice", async () => {
    render(<InitialDataEntryForm initialData={filled} />);
    await pick(water.label);
    await saveFromLastStep();
    expect(await screen.findByText("Review All Data")).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Continue to Report Type Selection/ })));
    expect(screen.getByText("Select Report Type")).toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });

  it("a remount that recovers a saved Biohazard job keeps it out of the report-type choice", async () => {
    sessionStorage.setItem("ra.initial-report-attempt:u1:standalone", "report-initial-recovered-key");
    recoveryAnswer = { state: "complete", reportId: "r7", jobType: "BIOHAZARD" };
    render(<InitialDataEntryForm initialData={filled} />);
    expect(await screen.findByText("Review All Data")).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Open the saved job/ })));
    expect(push).toHaveBeenCalledWith("/dashboard/reports/r7");
    expect(entryBodies).toHaveLength(0);
  });
});

