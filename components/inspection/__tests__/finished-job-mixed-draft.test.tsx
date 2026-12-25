// @vitest-environment jsdom
/**
 * RA-7968 - one unsent draft holds one person's work. A types, B signs in on
 * the same open screen: B must not be able to add to A's draft, because it can
 * only be sent or kept as A's.
 */
import "@testing-library/jest-dom/vitest";
import { createRef } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bootQueues,
  json,
  ownerA,
  ownerB,
  type Reply,
} from "@/lib/__tests__/helpers/finished-job-queues";

vi.mock("react-hot-toast", () => ({
  default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push() {}, replace() {}, refresh() {} }),
}));
vi.mock("@/lib/capture/cocoa-client", () => ({
  computeSha256: vi.fn(async () => "a".repeat(64)),
  getCurrentGps: vi.fn(async () => null),
}));
vi.mock("@/components/providers/CapacitorProvider", () => ({
  useCapacitor: () => ({ hasNativeCamera: false }),
}));
vi.mock("@/lib/capacitor", () => ({ fireHaptic: vi.fn() }));
vi.mock("@/hooks/use-bluetooth-meter", () => ({
  useBluetoothMeter: () => ({
    availability: "unavailable-no-api",
    paired: null,
    pairing: false,
    reading: false,
    lastReading: null,
    pair: async () => {},
    read: async () => null,
    disconnect: async () => {},
  }),
  isEnvironmentalReading: () => false,
  isMoistureReading: () => false,
}));

let uninstall: (() => void) | undefined;
async function boot(reply: Reply) {
  const app = await bootQueues(reply);
  uninstall = app.uninstall;
  return app;
}
beforeEach(() => {
  Object.assign(URL, { createObjectURL: vi.fn(() => "blob:test"), revokeObjectURL: vi.fn() });
});
afterEach(() => {
  cleanup();
  uninstall?.();
  uninstall = undefined;
  vi.unstubAllGlobals();
});

/** Types as a person can: a browser gives a locked field no input. */
function type(field: HTMLElement, value: string) {
  if (field.closest("fieldset:disabled") || (field as HTMLInputElement).disabled) return;
  fireEvent.change(field, { target: { value } });
}
const button = (name: string | RegExp) => screen.getByRole("button", { name });
function choose(file: File) {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [file] } });
}
const jpeg = () => new File([new Uint8Array([0xff, 0xd8, 0xff])], "room.jpg", { type: "image/jpeg" });
const notice = () => screen.queryByTestId("draft-author-notice");

async function openMoistureForm() {
  const { MoistureReadingEntryForm } = await import("../MoistureReadingEntryForm");
  render(<MoistureReadingEntryForm inspectionId="done" onSuccess={vi.fn()} />);
  type(screen.getByLabelText(/^Location/i), "Lounge");
  type(screen.getByLabelText(/Moisture Reading/i), "37");
}

async function openPanel() {
  const { default: Panel } = await import("../NIRClaimAssessmentPanel");
  const ref = createRef<import("../NIRClaimAssessmentPanel").NIRClaimAssessmentPanelHandle>();
  render(<Panel ref={ref} inspectionId="done" lockedClaimType="MOULD" />);
  await waitFor(() => expect(ref.current?.isReady()).toBe(true));
  return ref;
}

async function openMeter(mode: "moisture" | "environmental") {
  const { MeterPhotoCapture } = await import("../MeterPhotoCapture");
  render(<MeterPhotoCapture inspectionId="done" mode={mode} />);
  choose(jpeg());
}

const proposal = {
  proposalToken: "signed.token-value-123456",
  fileName: "lab.pdf",
  sha256: "a".repeat(64),
  document: { title: "Lab", author: "Acme", reportDate: "2026-09-12" },
  facts: [
    { field: "labName", value: "Acme", pageRef: 1, quote: "Acme Lab", status: "new", jobValue: null },
  ],
  gaps: [],
  rejectedCount: 0,
};
const meterReading = {
  brand: "protimeter",
  readingValue: 18.5,
  readingUnit: "WME",
  displayText: "18.5% WME",
  confidence: "high",
};
const server: Reply = (url, init) => {
  if (url.endsWith("/extract")) return json({ proposal });
  if (url.endsWith("/mould-remediation")) return json({ id: "m1", labName: null });
  if (url.endsWith("/australian-compliance")) return json({ id: "c1" });
  return init?.method === "POST" ? json({ reading: meterReading }) : json({}, 404);
};

/** Each screen, with the first person's work on it, and a control that edits it. */
const screens: Array<[string, () => Promise<() => HTMLElement>]> = [
  ["moisture-form", async () => {
    await openMoistureForm();
    return () => screen.getByLabelText(/Moisture Reading/i);
  }],
  ["quick-moisture", async () => {
    const { QuickMoistureEntry } = await import("@/components/mobile/QuickMoistureEntry");
    render(<QuickMoistureEntry inspectionId="done" />);
    for (const name of ["Floor - lounge", "3", "7"]) fireEvent.click(button(name));
    return () => button("8");
  }],
  ["metadata-form", async () => {
    const { MetadataCaptureForm } = await import("@/components/evidence/metadata-capture-form");
    render(
      <MetadataCaptureForm
        open
        evidenceClass="MOISTURE_READING"
        evidenceClassLabel="Moisture reading"
        inspectionId="done"
        workflowStepId="step_1"
        deviceType="WEB_BROWSER"
        submit={vi.fn()}
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const field = () => document.getElementById("metadata-location") as HTMLElement;
    type(field(), "Lounge");
    return field;
  }],
  ["tier3-photos", async () => {
    const { default: Tier3Questions } = await import("@/components/Tier3Questions");
    render(<Tier3Questions reportId="r1" onComplete={vi.fn()} />);
    const field = () => screen.getByPlaceholderText(/total affected area/i);
    type(field(), "Lounge 40 sqm");
    return field;
  }],
  ["report-reader", async () => {
    const { default: Reader } = await import("@/components/third-party-report/ThirdPartyReportReader");
    render(<Reader inspectionId="done" />);
    choose(new File(["%PDF-1.4"], "lab.pdf", { type: "application/pdf" }));
    fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
    return () => button("Dismiss");
  }],
  ["meter-photo", async () => {
    await openMeter("moisture");
    fireEvent.click(await screen.findByRole("button", { name: /Analyse meter photo with AI/i }));
    await screen.findByText(/Confirm Moisture Reading/i);
    return () => screen.getByPlaceholderText(/Master bedroom — east wall/i);
  }],
  ["camera-button", async () => {
    const { CapturePhotoFab } = await import("../CapturePhotoFab");
    render(<CapturePhotoFab inspectionId="done" inspectionStatus="SUBMITTED" />);
    choose(jpeg());
    return () => screen.getByPlaceholderText(/^Description/);
  }],
  ["assessment-panel", async () => {
    await openPanel();
    type(screen.getByLabelText("Laboratory"), "Lab from A");
    return () => screen.getByLabelText("Laboratory");
  }],
];

describe("RA-7968 the next person cannot add to a draft that is not theirs", () => {
  it.each(screens)("[%s] is locked while they are signed in, and opens for its author", async (_name, open) => {
    const app = await boot(server);
    const control = await open();
    await waitFor(() => expect(control()).toBeEnabled());
    expect(notice()).not.toBeInTheDocument();
    await act(() => app.signInAs(ownerB));
    expect(control()).toBeDisabled();
    expect(notice()).toBeInTheDocument();
    await act(() => app.signInAs(ownerA));
    expect(control()).toBeEnabled();
    expect(notice()).not.toBeInTheDocument();
  });

  it("[moisture-form] Save keeps only the first person's words, then the form is the next person's", async () => {
    const app = await boot(() => json({ moistureReading: { id: "r1" } }, 201));
    await openMoistureForm();
    const queued = vi.spyOn(app.readings, "queueWrite");
    await act(() => app.signInAs(ownerB));
    type(screen.getByLabelText(/Moisture Reading/i), "88");
    fireEvent.click(button(/Save Reading/i));
    await waitFor(() => expect(queued).toHaveBeenCalledTimes(1));
    await queued.mock.results[0].value;
    await waitFor(() => expect(notice()).not.toBeInTheDocument());
    expect(screen.getByLabelText(/Moisture Reading/i)).toBeEnabled();
    await act(() => app.signInAs(ownerA));
    const [mine] = await app.readings.getPendingEntries("done");
    expect(mine.payload).toMatchObject({ moistureLevel: 37 });
  });

  it("[assessment-panel] their words are not saved as the first person", async () => {
    const app = await boot(server);
    const ref = await openPanel();
    type(screen.getByLabelText("Laboratory"), "Lab from A");
    await act(() => app.signInAs(ownerB));
    type(screen.getByLabelText("Laboratory"), "Lab from B");
    await act(() => app.signInAs(ownerA));
    await act(() => ref.current!.persistAssessment());
    const [, init] = app.posts("/mould-remediation")[0];
    expect(String(init?.body)).toContain("Lab from A");
  });

  it("[assessment-panel] the compliance form is locked on its own", async () => {
    const app = await boot(server);
    await openPanel();
    const heading = button(/Australian Compliance/i);
    if (!screen.queryByPlaceholderText("e.g. J. Brown")) fireEvent.click(heading);
    const adjuster = () => screen.getByPlaceholderText("e.g. J. Brown");
    type(adjuster(), "Adjuster from A");
    await act(() => app.signInAs(ownerB));
    expect(adjuster()).toBeDisabled();
    expect(screen.getByLabelText("Laboratory")).toBeEnabled();
    await act(() => app.signInAs(ownerA));
    expect(adjuster()).toBeEnabled();
  });
});
