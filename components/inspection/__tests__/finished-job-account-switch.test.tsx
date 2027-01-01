// @vitest-environment jsdom
/**
 * RA-7968 - work on a capture screen is only ever sent as the account that made
 * it. Every screen, for another person signing in and for the same person moved
 * to another workspace.
 */
import "@testing-library/jest-dom/vitest";
import { createRef, Suspense } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bootQueues,
  json,
  ownerA,
  ownerAElsewhere,
  ownerB,
  type Reply,
} from "@/lib/__tests__/helpers/finished-job-queues";

const CHANGED = /account on this device changed/i;
const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }));
vi.mock("react-hot-toast", () => ({ default: toast }));
const stable = vi.hoisted(() => ({
  router: { push: () => {}, replace: () => {}, refresh: () => {} },
}));
vi.mock("next/navigation", () => ({ useRouter: () => stable.router }));
vi.mock("@/app/dashboard/inspections/[id]/voice/_fire/fire-client", () => ({
  getFireWalkthrough: vi.fn(async () => ({ ok: true, data: { applicable: false } })),
}));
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

type App = Awaited<ReturnType<typeof bootQueues>>;
let uninstall: (() => void) | undefined;
async function boot(reply: Reply) {
  const app = await bootQueues(reply);
  uninstall = app.uninstall;
  return app;
}

let recognition: { onresult?: (event: unknown) => void };
beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(URL, { createObjectURL: vi.fn(() => "blob:test"), revokeObjectURL: vi.fn() });
});
afterEach(() => {
  cleanup();
  uninstall?.();
  uninstall = undefined;
  vi.unstubAllGlobals();
});

const down = () => json({ error: "down" }, 503);
const jpeg = () => new File([new Uint8Array([0xff, 0xd8, 0xff])], "room.jpg", { type: "image/jpeg" });
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const type = (label: RegExp | string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

const switches: Array<[string, (app: App) => Promise<void>]> = [
  ["another person signs in", (app) => app.signInAs(ownerB)],
  ["the same person moves to another workspace", (app) => app.moveTo(ownerAElsewhere)],
];

describe.each(switches)("RA-7968 when %s", (_name, change) => {
  it.each(["quick-moisture", "moisture-form"])(
    "[%s] a typed reading is not sent, and waits for the person who took it",
    async (client) => {
      const app = await boot(() => json({ moistureReading: { id: "r1" } }, 201));
      if (client === "quick-moisture") {
        const { QuickMoistureEntry } = await import("@/components/mobile/QuickMoistureEntry");
        render(<QuickMoistureEntry inspectionId="done" />);
        for (const name of ["Floor - lounge", "3", "7"]) click(name);
      } else {
        const { MoistureReadingEntryForm } = await import("../MoistureReadingEntryForm");
        render(<MoistureReadingEntryForm inspectionId="done" onSuccess={vi.fn()} />);
        type(/^Location/i, "Lounge");
        type(/Moisture Reading/i, "37");
      }
      const queued = vi.spyOn(app.readings, "queueWrite");
      await act(() => change(app));
      click(/Save Reading/i);
      await waitFor(() => expect(queued).toHaveBeenCalledTimes(1));
      await queued.mock.results[0].value;
      expect(app.posts("/moisture")).toHaveLength(0);
      expect(await app.readings.getPendingEntries("done")).toHaveLength(0);
      await act(() => app.signInAs(ownerA));
      const [mine] = await app.readings.getPendingEntries("done");
      expect(mine.payload).toMatchObject({
        location: expect.stringMatching(/lounge/i),
        moistureLevel: 37,
      });
      expect(mine.firstSentAt).toBeUndefined();
    },
  );

  it("[contents-photo] Retry does not send it, and sends it once its owner is back", async () => {
    let up = false;
    const app = await boot((_url, init) => {
      if (!up) return down();
      return init?.method === "POST"
        ? json({ photo: { id: "p1" } }, 201)
        : json({ photos: [{ id: "p1", url: "https://x/p1.jpg" }] });
    });
    const { ContentsItemPhoto } = await import("../ContentsItemPhoto");
    const onChange = vi.fn(() => true);
    render(
      <ContentsItemPhoto inspectionId="done" stage="before" itemDescription="Sofa" url={null} onChange={onChange} />,
    );
    fireEvent.change(screen.getByLabelText("Choose before photo"), { target: { files: [jpeg()] } });
    const retry = await screen.findByRole("button", { name: "Retry before photo" });
    await waitFor(() => expect(retry).toBeEnabled());
    up = true;
    await act(() => change(app));
    click("Retry before photo");
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(CHANGED));
    expect(app.posts("/photos")).toHaveLength(1);
    await act(() => app.signInAs(ownerA));
    click("Retry before photo");
    await waitFor(() => expect(onChange).toHaveBeenCalledWith("https://x/p1.jpg"));
    expect(app.posts("/photos")).toHaveLength(2);
  });

  it("[metadata-form] nothing is signed or sent, and the entry stays", async () => {
    const app = await boot(() => json({}, 201));
    const { MetadataCaptureForm } = await import("@/components/evidence/metadata-capture-form");
    const submit = vi.fn();
    render(
      <MetadataCaptureForm
        open
        evidenceClass="MOISTURE_READING"
        evidenceClassLabel="Moisture reading"
        inspectionId="done"
        workflowStepId="step_1"
        deviceType="WEB_BROWSER"
        submit={submit}
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    for (const [id, value] of [
      ["metadata-location", "Lounge"],
      ["metadata-surfaceType", "Plasterboard"],
      ["metadata-moistureLevel", "18.4"],
      ["metadata-depth", "Surface"],
    ]) {
      fireEvent.change(document.getElementById(id) as HTMLElement, { target: { value } });
    }
    await act(() => change(app));
    click("Save entry");
    expect(await screen.findByText(CHANGED)).toBeInTheDocument();
    expect(submit).not.toHaveBeenCalled();
    expect(document.getElementById("metadata-location")).toHaveValue("Lounge");
    submit.mockResolvedValue({
      ok: false,
      status: 503,
      data: null,
      idempotencyKey: "k",
      mayHaveSaved: false,
    });
    await act(() => app.signInAs(ownerA));
    click("Retry");
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  });

  describe("spoken words", () => {
    beforeEach(() => {
      vi.stubGlobal(
        "SpeechRecognition",
        class {
          onresult?: (event: unknown) => void;
          constructor() {
            recognition = this;
          }
          start() {}
          stop() {}
        },
      );
      vi.stubGlobal("SpeechSynthesisUtterance", class { constructor(readonly text: string) {} });
      vi.stubGlobal("speechSynthesis", { cancel: () => {}, speak: () => {} });
      vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
      Element.prototype.scrollTo = () => {};
    });

    async function listen(observation: () => Response | Promise<Response>) {
      const app = await boot((url) =>
        url.endsWith("/voice/session")
          ? json({ session: { sessionId: "s1" }, greeting: "Hello", pendingItems: [] })
          : observation(),
      );
      const { default: VoiceSessionPage } = await import(
        "@/app/dashboard/inspections/[id]/voice/page"
      );
      await act(async () => {
        render(
          <Suspense fallback={null}>
            <VoiceSessionPage params={Promise.resolve({ id: "done" })} />
          </Suspense>,
        );
      });
      fireEvent.click(await screen.findByRole("button", { name: "Start Session" }));
      fireEvent.pointerDown(await screen.findByRole("button", { name: "Hold to speak" }));
      return app;
    }
    const speak = () =>
      act(async () => {
        recognition.onresult?.({
          results: [Object.assign([{ transcript: "Lounge wall is wet" }], { isFinal: true })],
        });
      });

    it("[voice-observation] are not sent when the change came while speaking, or by Retry", async () => {
      const app = await listen(() => json({}, 201));
      await act(() => change(app));
      await speak();
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(CHANGED));
      expect(screen.getByRole("alert")).toHaveTextContent("Lounge wall is wet");
      click("Retry");
      await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled());
      expect(app.posts("/voice/observation")).toHaveLength(0);
    });

    it("[voice-observation] open no new session as the next account when the old one expired", async () => {
      let app: App | undefined;
      app = await listen(async () => {
        await change(app as App);
        return json({ error: { code: "NOT_FOUND", message: "gone" } }, 404);
      });
      await speak();
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(CHANGED));
      expect(app.posts("/voice/session")).toHaveLength(1);
      expect(app.posts("/voice/observation")).toHaveLength(1);
    });
  });

  it("[report-reader] checked facts are not saved, and stay on screen", async () => {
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
    const app = await boot(() => json({ proposal }));
    const { default: Reader } = await import(
      "@/components/third-party-report/ThirdPartyReportReader"
    );
    render(<Reader inspectionId="done" />);
    fireEvent.change(screen.getByLabelText("Laboratory report PDF"), {
      target: { files: [new File(["%PDF-1.4"], "lab.pdf", { type: "application/pdf" })] },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
    await act(() => change(app));
    click(/Save 1 accepted/);
    expect(await screen.findByText(CHANGED)).toBeInTheDocument();
    expect(app.posts("/confirm")).toHaveLength(0);
    expect(screen.getByRole("button", { name: /Save 1 accepted/ })).toBeEnabled();
  });

  it("[tier3-photos] nothing on the form is sent, and the photos stay", async () => {
    const app = await boot(() => json({}));
    const { default: Tier3Questions } = await import("@/components/Tier3Questions");
    render(<Tier3Questions reportId="r1" onComplete={vi.fn()} />);
    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [jpeg()] },
    });
    await screen.findByAltText(/ 1$/);
    await act(() => change(app));
    click(/Save & Complete/);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(CHANGED)),
    );
    const writes = app.fetchMock.mock.calls.filter(([, init]) => init?.method);
    expect(writes).toHaveLength(0);
    expect(screen.getByAltText(/ 1$/)).toBeInTheDocument();
  });

  it("[assessment-panel] an unsaved edit is not saved, and the next account's own edit is", async () => {
    const app = await boot((url, init) =>
      init?.method === "POST" || url.endsWith("/mould-remediation")
        ? json({ id: "m1", labName: null })
        : json({}, 404),
    );
    const { default: Panel } = await import("../NIRClaimAssessmentPanel");
    const ref = createRef<import("../NIRClaimAssessmentPanel").NIRClaimAssessmentPanelHandle>();
    render(<Panel ref={ref} inspectionId="done" lockedClaimType="MOULD" />);
    await waitFor(() => expect(ref.current?.isReady()).toBe(true));
    type("Laboratory", "Northside Lab");
    await act(() => change(app));
    await expect(act(() => ref.current!.persistAssessment())).rejects.toThrow(CHANGED);
    expect(app.posts("/mould-remediation")).toHaveLength(0);
    expect(screen.getByLabelText("Laboratory")).toHaveValue("Northside Lab");

    await act(() => app.signInAs(ownerA));
    await act(() => ref.current!.persistAssessment());
    await act(() => change(app));
    type("Laboratory", "Southside Lab");
    await act(() => ref.current!.persistAssessment());
    expect(app.posts("/mould-remediation")).toHaveLength(2);
  });
});
