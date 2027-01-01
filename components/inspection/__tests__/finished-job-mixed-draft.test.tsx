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

async function openQuick() {
  const { QuickMoistureEntry } = await import("@/components/mobile/QuickMoistureEntry");
  render(<QuickMoistureEntry inspectionId="done" />);
}
async function openEmptyMoistureForm() {
  const { MoistureReadingEntryForm } = await import("../MoistureReadingEntryForm");
  render(<MoistureReadingEntryForm inspectionId="done" onSuccess={vi.fn()} />);
}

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

const discards: Array<[string, () => Promise<void>, string | RegExp]> = [
  ["camera-button", async () => void (await screens[6][1]()), "Cancel"],
  ["metadata-form", async () => void (await screens[2][1]()), "Cancel"],
  ["report-reader", async () => void (await screens[4][1]()), "Cancel, save nothing"],
  ["meter-photo reading", async () => void (await screens[5][1]()), "Retake"],
  ["meter-photo moisture", async () => { await openMeter("moisture"); await screen.findByAltText(/preview/i); }, "Clear photo"],
  ["meter-photo environmental", async () => { await openMeter("environmental"); await screen.findByAltText(/preview/i); }, "Clear photo"],
  ["moisture-form", async () => {
    const { MoistureReadingEntryForm } = await import("../MoistureReadingEntryForm");
    render(<MoistureReadingEntryForm inspectionId="done" onSuccess={vi.fn()} onCancel={vi.fn()} />);
    type(screen.getByLabelText(/^Location/i), "Lounge");
  }, "Cancel"],
  ["contents-photo", async () => {
    const { ContentsItemPhoto } = await import("../ContentsItemPhoto");
    render(<ContentsItemPhoto inspectionId="done" stage="before" itemDescription="Sofa" url={null} onChange={() => true} />);
    choose(jpeg());
    await screen.findByRole("button", { name: /^Retry/ });
  }, /^Add /],
];

describe("RA-7968 only its author can throw a draft away", () => {
  it.each(discards)("[%s] the discard control waits for the author", async (_name, open, control) => {
    const app = await boot((url, init) =>
      url.endsWith("/photos") ? json({ error: "down" }, 503) : server(url, init));
    await open();
    await waitFor(() => expect(button(control)).toBeEnabled());
    await act(() => app.signInAs(ownerB));
    expect(button(control)).toBeDisabled();
    expect(notice()).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await act(() => app.signInAs(ownerA));
    expect(button(control)).toBeEnabled();
  });

  it("[assessment-panel] another claim type cannot be chosen over it", async () => {
    const app = await boot(server);
    const { default: Panel } = await import("../NIRClaimAssessmentPanel");
    render(<Panel inspectionId="done" />);
    fireEvent.click(button(/Mould/i));
    await waitFor(() => expect(screen.getByLabelText("Laboratory")).toBeEnabled());
    type(screen.getByLabelText("Laboratory"), "Lab from A");
    await act(() => app.signInAs(ownerB));
    expect(button(/^Fire/i)).toBeDisabled();
    await act(() => app.signInAs(ownerA));
    expect(screen.getByLabelText("Laboratory")).toHaveValue("Lab from A");
  });

  it("[assessment-panel] sample data does not go into it, and has an author of its own", async () => {
    const app = await boot(server);
    const ref = await openPanel();
    act(() => ref.current!.applyQuickFillSeed({ assessment: { labName: "Seed by A" } }));
    await act(() => app.signInAs(ownerB));
    expect(screen.getByLabelText("Laboratory")).toBeDisabled();
    act(() => ref.current!.applyQuickFillSeed({ assessment: { labName: "Seed by B" } }));
    expect(screen.getByLabelText("Laboratory")).toHaveValue("Seed by A");
  });
});

describe("RA-7968 only its author can replace a held file", () => {
  const photo = (name: string) => new File([new Uint8Array([0xff, 0xd8, 0xff])], name, { type: "image/jpeg" });
  const caption = () => screen.getByPlaceholderText(/^Description/);
  const sentFile = (init?: RequestInit) => ((init?.body as FormData).get("file") as File).name;

  it("[camera-button] the next person's photo does not take its place", async () => {
    const app = await boot(server);
    const { CapturePhotoFab } = await import("../CapturePhotoFab");
    render(<CapturePhotoFab inspectionId="done" inspectionStatus="SUBMITTED" />);
    choose(photo("from-a.jpg"));
    type(await screen.findByPlaceholderText(/^Description/), "A caption");
    await act(() => app.signInAs(ownerB));
    expect(screen.getByLabelText("Capture photo")).toBeDisabled();
    await act(async () => choose(photo("from-b.jpg")));
    expect(notice()).toBeInTheDocument();
    expect(caption()).toBeDisabled();
    await act(() => app.signInAs(ownerA));
    fireEvent.click(button(/^Save photo/i));
    await waitFor(() => expect(app.posts("/photos")).toHaveLength(1));
    expect(sentFile(app.posts("/photos")[0][1])).toBe("from-a.jpg");
  });

  it("[camera-button] a photo still being prepared is already its author's", async () => {
    const app = await boot(server);
    const { computeSha256 } = await import("@/lib/capture/cocoa-client");
    let finish = (_hash: string) => {};
    vi.mocked(computeSha256).mockImplementationOnce(() => new Promise((done) => { finish = done; }));
    const { CapturePhotoFab } = await import("../CapturePhotoFab");
    render(<CapturePhotoFab inspectionId="done" inspectionStatus="SUBMITTED" />);
    choose(photo("from-a.jpg"));
    await waitFor(() => expect(computeSha256).toHaveBeenCalled());
    await act(() => app.signInAs(ownerB));
    await act(async () => choose(photo("from-b.jpg")));
    expect(screen.queryByPlaceholderText(/^Description/)).not.toBeInTheDocument();
    await act(async () => finish("a".repeat(64)));
    expect(await screen.findByPlaceholderText(/^Description/)).toBeDisabled();
    expect(notice()).toBeInTheDocument();
  });

  it("[camera-button] a photo that could not be prepared leaves the camera free", async () => {
    const app = await boot(server);
    const { computeSha256 } = await import("@/lib/capture/cocoa-client");
    vi.mocked(computeSha256).mockRejectedValueOnce(new Error("bad photo"));
    const { CapturePhotoFab } = await import("../CapturePhotoFab");
    render(<CapturePhotoFab inspectionId="done" inspectionStatus="SUBMITTED" />);
    await act(async () => choose(photo("from-a.jpg")));
    await act(() => app.signInAs(ownerB));
    await waitFor(() => expect(screen.getByLabelText("Capture photo")).toBeEnabled());
    choose(photo("from-b.jpg"));
    expect(await screen.findByPlaceholderText(/^Description/)).toBeEnabled();
  });

  it("[meter-photo] the next person cannot read a number off it", async () => {
    const app = await boot(server);
    await openMeter("moisture");
    const read = () => button(/Analyse meter photo with AI/i);
    await screen.findByAltText(/preview/i);
    await act(() => app.signInAs(ownerB));
    expect(read()).toBeDisabled();
    await act(() => app.signInAs(ownerA));
    expect(read()).toBeEnabled();
  });

  it("[report-reader] a report that could not be read leaves the picker free", async () => {
    let answers = 0;
    const app = await boot((url, init) =>
      url.endsWith("/extract") && answers++ === 0 ? json({ error: "down" }, 503) : server(url, init));
    const { default: Reader } = await import("@/components/third-party-report/ThirdPartyReportReader");
    render(<Reader inspectionId="done" />);
    const pdf = () => new File(["%PDF-1.4"], "lab.pdf", { type: "application/pdf" });
    choose(pdf());
    await screen.findByTestId("third-party-report-error");
    await act(() => app.signInAs(ownerB));
    choose(pdf());
    expect(await screen.findByRole("button", { name: "Accept" })).toBeEnabled();
  });
});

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

  const FIRST_TOUCHES: Array<[string, () => Promise<unknown>, () => HTMLElement, (el: HTMLElement) => void]> = [
    ...(["Material", "Meter Type", "Depth"] as const).map((label): (typeof FIRST_TOUCHES)[number] => [
      `[moisture-form] ${label}`,
      openEmptyMoistureForm,
      () => screen.getByLabelText(new RegExp(`^${label}`, "i")),
      (el) => type(el, (el as HTMLSelectElement).options[1].value),
    ]),
    ["[moisture-form] a tick box", openEmptyMoistureForm, () => screen.getAllByRole("checkbox")[0], (el) => fireEvent.click(el)],
    ["[quick-moisture] a location", openQuick, () => button("Floor - lounge"), (el) => fireEvent.click(el)],
    ["[quick-moisture] a material", openQuick, () => button(/timber/i), (el) => fireEvent.click(el)],
  ];
  it.each(FIRST_TOUCHES)("%s as the only choice made so far still belongs to its author", async (_name, open, control, touch) => {
    const app = await boot(server);
    await open();
    touch(control());
    await act(() => app.signInAs(ownerB));
    expect(control()).toBeDisabled();
  });

  it("[quick-moisture] an untouched form is anyone's", async () => {
    const app = await boot(server);
    await openQuick();
    await act(() => app.signInAs(ownerB));
    expect(button("Floor - lounge")).toBeEnabled();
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
