// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-hot-toast", () => ({
  default: Object.assign(vi.fn(), {
    success: vi.fn(), error: vi.fn(), loading: vi.fn(), dismiss: vi.fn(),
  }),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "u1", role: "ADMIN" } } }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/lib/capacitor", () => ({ isCapacitorIOS: () => false }));

import InitialDataEntryForm from "@/components/InitialDataEntryForm";
import InspectionReportViewer from "@/components/InspectionReportViewer";
import { FormNavigation } from "@/components/initial-data-entry/FormNavigation";
import { chooseWaterAndContinue } from "@/components/__tests__/helpers/choose-job-type";

const entryBodies: Record<string, unknown>[] = [];
const entryKeys: string[] = [];
const calls: string[] = [];
let inspectionWarning: string | null = null;
let saveFailures = 0;
let nextEntryResponse: Response | null = null;
function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}
beforeEach(() => {
  entryBodies.length = 0;
  entryKeys.length = 0;
  calls.length = 0;
  inspectionWarning = null;
  saveFailures = 0;
  nextEntryResponse = null;
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push(url);
    if (url === "/api/reports/initial-entry") {
      entryBodies.push(JSON.parse(String(init?.body)));
      entryKeys.push(new Headers(init?.headers).get("Idempotency-Key") ?? "");
      if (saveFailures > 0) {
        saveFailures -= 1;
        throw new Error("synthetic lost response");
      }
      if (nextEntryResponse) {
        const response = nextEntryResponse;
        nextEntryResponse = null;
        return response;
      }
      return jsonResponse({ report: { id: "r1" }, inspectionLinkWarning: inspectionWarning });
    }
    if (url === "/api/reports/r9/equipment") {
      return jsonResponse({
        scopeAreas: [{ name: "Lounge", length: 4, width: 4, height: 2.7, wetPercentage: 100 }],
        equipmentSelection: [null, { groupId: "lgr-85", quantity: 2, dailyRate: 61 }],
      });
    }
    if (url === "/api/reports/r1") return jsonResponse({ id: "r1", status: "DRAFT", detailedReport: null, reportDepthLevel: null });
    if (url.includes("/api/user/quick-fill-credits")) return jsonResponse({ hasUnlimited: true, creditsRemaining: 0 });
    return jsonResponse({});
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe("initial entry requires an explicit save and generation action", () => {
  it("saves a pre-inspection draft with no technician report", async () => {
    render(<InitialDataEntryForm initialData={{
      clientName: "Synthetic Client", propertyAddress: "1 Test Street", propertyPostcode: "4000",
      jobType: "WATER",
    }} />);
    for (let i = 0; i < 11; i++) {
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Next" })));
    }
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Save & Continue/ })));
    expect(entryBodies).toHaveLength(1);
    expect(entryBodies[0].technicianFieldReport).toBe("");
  });

  it("surfaces a failed inspection link while retaining the saved report", async () => {
    inspectionWarning = "Report saved, but its inspection link could not be updated.";
    const toast = (await import("react-hot-toast")).default;
    const { container } = render(<InitialDataEntryForm initialData={{
      clientName: "Synthetic Client", propertyAddress: "1 Test Street", propertyPostcode: "4000",
      jobType: "WATER",
    }} />);
    await act(async () => fireEvent.submit(container.querySelector("form")!));
    expect(entryBodies).toHaveLength(1);
    expect(toast.error).toHaveBeenCalledWith(inspectionWarning);
    expect(await screen.findByText("Review All Data")).toBeInTheDocument();
  });

  it("reuses the create key after a lost response so a retry cannot charge twice", async () => {
    saveFailures = 1;
    const { container } = render(<InitialDataEntryForm initialData={{
      clientName: "Synthetic Client", propertyAddress: "1 Test Street", propertyPostcode: "4000",
      jobType: "WATER",
    }} />);
    await act(async () => fireEvent.submit(container.querySelector("form")!));
    await act(async () => fireEvent.submit(container.querySelector("form")!));
    expect(entryBodies).toHaveLength(2);
    expect(entryKeys[0].length).toBeGreaterThanOrEqual(8);
    expect(entryKeys[1]).toBe(entryKeys[0]);
    expect(await screen.findByText("Review All Data")).toBeInTheDocument();
  });

  it("keeps the create key after an uncertain 409 in the apiError shape", async () => {
    // The route answers a lost reservation with apiError's object envelope and
    // the uncertainty header. Dropping the key here would let the next submit
    // charge again if the first attempt committed.
    const message = "Report creation could not be verified; check its status before retrying";
    nextEntryResponse = new Response(
      JSON.stringify({ error: { code: "CONFLICT", message, eventId: "e1" } }),
      {
        status: 409,
        headers: {
          "Content-Type": "application/json",
          "X-RestoreAssist-Idempotency-Uncertain": "true",
        },
      },
    );
    const toast = (await import("react-hot-toast")).default;
    const { container } = render(<InitialDataEntryForm initialData={{
      clientName: "Synthetic Client", propertyAddress: "1 Test Street", propertyPostcode: "4000",
      jobType: "WATER",
    }} />);
    await act(async () => fireEvent.submit(container.querySelector("form")!));
    await act(async () => fireEvent.submit(container.querySelector("form")!));
    expect(entryKeys).toHaveLength(2);
    expect(entryKeys[1]).toBe(entryKeys[0]);
    expect(toast.error).toHaveBeenCalledWith(message);
  });

  it("moving to the last step does not submit the reused navigation button", () => {
    const submitted = vi.fn((event: React.FormEvent) => event.preventDefault());
    function Wizard() {
      const [step, setStep] = useState(0);
      return <form onSubmit={submitted}>
        <FormNavigation currentStep={step} totalSteps={2} isValid isLastStep={step === 1}
          loading={false} onPrevious={() => setStep(0)} onNext={() => setStep(1)} />
      </form>;
    }
    render(<Wizard />);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByRole("button", { name: /Save & Continue/ })).toBeInTheDocument();
    expect(submitted).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Save & Continue/ }));
    expect(submitted).toHaveBeenCalledOnce();
  });

  it("keeps missing screens and calculator examples out of an explicit save", async () => {
    const { container } = render(<InitialDataEntryForm initialData={{
      clientName: "Synthetic Client", propertyAddress: "1 Test Street", propertyPostcode: "4000",
      jobType: "WATER",
      technicianFieldReport: "Synthetic intake notes", scopeAreas: [{
        name: "Test room", length: 4, width: 4, height: 2.7, wetPercentage: 100,
      }],
    }} />);
    await act(async () => fireEvent.submit(container.querySelector("form")!));
    expect(entryBodies).toHaveLength(1);
    expect(entryBodies[0].methamphetamineScreen).toBe("");
    expect(entryBodies[0].biologicalMouldDetected).toBe(false);
    expect(entryBodies[0].equipmentData).toBeNull();
    expect(await screen.findByText("Review All Data")).toBeInTheDocument();
    expect(screen.queryByText(/Equipment Selection \(/)).not.toBeInTheDocument();
  });

  it("starts a blank claim with meth screening unassessed", async () => {
    const { container } = render(<InitialDataEntryForm />);
    await chooseWaterAndContinue();
    fireEvent.change(screen.getByPlaceholderText("Enter client's full name"), {
      target: { value: "Synthetic Client" },
    });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Next" })));
    fireEvent.change(screen.getByPlaceholderText("Start typing an address to search…"), {
      target: { value: "1 Test Street" },
    });
    fireEvent.change(container.querySelector('input[maxlength="4"]')!, {
      target: { value: "4000" },
    });
    for (let i = 0; i < 7; i++) {
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Next" })));
    }
    const methScreen = [...container.querySelectorAll("select")].find((element) =>
      [...element.options].some((option) => option.value === "NEGATIVE"));
    expect(methScreen).toHaveValue("");
    await act(async () => fireEvent.submit(container.querySelector("form")!));
    expect(entryBodies).toHaveLength(1);
    expect(entryBodies[0].methamphetamineScreen).toBe("");
  });

  it("includes supplied calculator inputs only after the explicit choice", async () => {
    const { container } = render(<InitialDataEntryForm initialData={{
      clientName: "Synthetic Client", propertyAddress: "1 Test Street", propertyPostcode: "4000",
      jobType: "WATER",
      technicianFieldReport: "Synthetic intake notes", psychrometricWaterClass: 3,
      psychrometricTemperature: 21, psychrometricHumidity: 67,
      scopeAreas: [{ name: "Test room", length: 4, width: 4, height: 2.7, wetPercentage: 50 }],
    }} />);
    for (let i = 0; i < 11; i++) {
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Next" })));
    }
    fireEvent.click(screen.getByRole("checkbox", {
      name: /Include this equipment estimate and its inputs/,
    }));
    await act(async () => fireEvent.submit(container.querySelector("form")!));
    expect(entryBodies).toHaveLength(1);
    expect((entryBodies[0].equipmentData as any).psychrometricAssessment).toMatchObject({
      waterClass: 3, temperature: 21, humidity: 67,
    });
  });

  it("keeps explicitly supplied positive findings", async () => {
    const { container } = render(<InitialDataEntryForm initialData={{
      clientName: "Synthetic Client", propertyAddress: "1 Test Street", propertyPostcode: "4000",
      jobType: "WATER",
      technicianFieldReport: "Synthetic intake notes", methamphetamineScreen: "POSITIVE",
      biologicalMouldDetected: true, biologicalMouldCategory: "CAT 2",
    }} />);
    await act(async () => fireEvent.submit(container.querySelector("form")!));
    expect(entryBodies).toHaveLength(1);
    expect(entryBodies[0].methamphetamineScreen).toBe("POSITIVE");
    expect(entryBodies[0].biologicalMouldDetected).toBe(true);
    expect(entryBodies[0].biologicalMouldCategory).toBe("CAT 2");
  });

  it("opens an ungenerated draft without starting generation", async () => {
    render(<InspectionReportViewer reportId="r1" />);
    await screen.findByRole("button", { name: "Generate Basic Report" });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 650)); });
    expect(calls).not.toContain("/api/reports/generate-inspection-report");
    fireEvent.click(screen.getByRole("button", { name: "Generate Basic Report" }));
    await waitFor(() => expect(calls).toContain("/api/reports/generate-inspection-report"));
  });

  it("saves an unknown-hazard draft and opens it without generating a report", async () => {
    const { container, unmount } = render(<InitialDataEntryForm initialData={{
      clientName: "Synthetic Client", propertyAddress: "1 Test Street", propertyPostcode: "4000",
      jobType: "WATER",
    }} />);
    await act(async () => fireEvent.submit(container.querySelector("form")!));
    expect(entryBodies).toHaveLength(1);
    expect(entryBodies[0].methamphetamineScreen).toBe("");
    expect(entryBodies[0].biologicalMouldDetected).toBe(false);
    unmount();

    render(<InspectionReportViewer reportId="r1" />);
    await screen.findByRole("button", { name: "Generate Basic Report" });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 650)); });
    expect(calls).not.toContain("/api/reports/generate-inspection-report");
  });
});

describe("RA-8281 B1 round 13 review 8: a saved equipment line the form cannot read", () => {
  it("is named on the equipment step and on the review, and the form never writes the saved list back", async () => {
    const { container } = render(<InitialDataEntryForm initialReportId="r9" initialData={{
      clientName: "Synthetic Client", propertyAddress: "1 Test Street", propertyPostcode: "4000",
      jobType: "WATER",
    }} />);
    await waitFor(() => expect(calls).toContain("/api/reports/r9/equipment"));
    let include: HTMLElement | null = null;
    for (let i = 0; i < 12 && !include; i++) {
      include = screen.queryByLabelText(/Include this equipment estimate/);
      if (!include) await act(async () => fireEvent.click(screen.getByRole("button", { name: "Next" })));
    }
    expect(include).not.toBeNull();
    const notice = await screen.findByRole("alert");
    expect(notice).toHaveTextContent("1 saved equipment line could not be read");
    expect(notice).toHaveTextContent("This screen does not change the saved list.");
    expect(screen.queryByRole("button", { name: /Remove unreadable/ })).toBeNull();

    // Submitting an existing report opens the review; nothing is posted, so
    // the unreadable saved line cannot be deleted from here.
    await act(async () => fireEvent.click(include!));
    await act(async () => fireEvent.submit(container.querySelector("form")!));
    expect(await screen.findByText("Review All Data")).toBeInTheDocument();
    expect(entryBodies).toHaveLength(0);
    expect(calls.filter((url) => url.includes("/equipment"))).toEqual(["/api/reports/r9/equipment"]);
    // The review carries its own notice (the equipment step may not be the
    // one on screen when the review opens): the step's and the review's.
    expect(screen.getAllByRole("alert").filter((el) =>
      el.textContent?.includes("1 saved equipment line could not be read"))).toHaveLength(2);
  });
});

describe("RA-8281 B1 (CodeRabbit on #2533): the unreadable count never outlives the report it came from", () => {
  it("a later load with no saved equipment clears the notice", async () => {
    const initialData = { clientName: "Synthetic Client", propertyAddress: "1 Test Street", propertyPostcode: "4000", jobType: "WATER" };
    const { rerender } = render(<InitialDataEntryForm initialReportId="r9" initialData={initialData} />);
    await waitFor(() => expect(calls).toContain("/api/reports/r9/equipment"));
    let include: HTMLElement | null = null;
    for (let i = 0; i < 12 && !include; i++) {
      include = screen.queryByLabelText(/Include this equipment estimate/);
      if (!include) await act(async () => fireEvent.click(screen.getByRole("button", { name: "Next" })));
    }
    expect(await screen.findByText("1 saved equipment line could not be read")).toBeInTheDocument();

    // Report r1 has no saved equipment (the stub answers {}).
    await act(async () => rerender(<InitialDataEntryForm initialReportId="r1" initialData={initialData} />));
    await waitFor(() => expect(calls).toContain("/api/reports/r1/equipment"));
    await waitFor(() => expect(screen.queryByText("1 saved equipment line could not be read")).toBeNull());
  });
});
