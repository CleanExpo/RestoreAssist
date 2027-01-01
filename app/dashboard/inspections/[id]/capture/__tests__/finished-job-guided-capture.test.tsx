// @vitest-environment jsdom
/** RA-7968 - guided capture and its reading form on a finished job. */
import "@testing-library/jest-dom/vitest";
import { Suspense } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { finishedJob, json } from "@/lib/__tests__/helpers/finished-job-queues";
import { ownerA, ownerAElsewhere, ownerB } from "@/lib/__tests__/helpers/finished-job-queues";
import { endOfflineSession, refreshOfflineOwner, setOfflineSession } from "@/lib/offline/account-boundary";
import type { MetadataEvidenceDraft } from "@/lib/evidence/submit-metadata-evidence";

const REASON = "This job is finished.";
const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }));
vi.mock("react-hot-toast", () => ({ default: toast }));
const stable = vi.hoisted(() => ({
  router: { push: () => {}, replace: () => {}, refresh: () => {} },
  session: { data: { user: { id: "user_1" } } },
  ask: vi.fn(async (_question: { title: string }) => false),
}));
vi.mock("next/navigation", () => ({ useRouter: () => stable.router }));
vi.mock("next-auth/react", () => ({ useSession: () => stable.session }));
vi.mock("@/components/providers/CapacitorProvider", () => ({
  useCapacitor: () => ({ isNative: false }),
}));
vi.mock("@/components/ConfirmDialog", () => ({
  useConfirmDialog: () => ({ ask: stable.ask, Mount: () => null }),
}));
vi.mock("@/lib/offline/inspection-store", () => ({ getQueuedDraftCount: vi.fn(async () => 0) }));
vi.mock("@/components/inspections/adaptive-guidance-panel", () => ({
  AdaptiveGuidancePanel: () => null,
}));
vi.mock("@/components/inspections/submission-gate-panel", () => ({
  SubmissionGatePanel: () => null,
}));
vi.mock("@/components/inspections/field-evidence-checklist-panel", () => ({
  FieldEvidenceChecklistPanel: () => null,
}));
vi.mock("@/lib/evidence/ios-capture", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/evidence/ios-capture")>()),
  pickEvidencePhotoFile: vi.fn(async () => new File(["jpeg"], "photo.jpg", { type: "image/jpeg" })),
  evidencePhotoFromFile: vi.fn(async () => ({
    blob: new Blob(["jpeg"], { type: "image/jpeg" }),
    filename: "photo.jpg",
    manifest: { sha256: "a".repeat(64), capturedAt: "2026-11-16T00:00:00.000Z" },
  })),
  buildEvidenceFormData: vi.fn(() => new FormData()),
  evidenceIdempotencyKey: vi.fn(async () => "idem-key-1"),
}));
vi.mock("@/lib/evidence/device-signing", () => ({
  ensureDeviceKeyRegistered: vi.fn(async () => ({ keyId: "key-1" })),
  recoverFromRejectedKey: vi.fn(async () => undefined),
  createSignedManifest: vi.fn(async () => ({ manifestJson: "{}", signature: "sig" })),
}));

import CaptureWorkflowPage from "../page";
import { MetadataCaptureForm } from "@/components/evidence/metadata-capture-form";

beforeEach(() => {
  toast.error.mockClear();
  stable.ask.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Who the server says is signed in. Null: it does not say. */
let signedIn: typeof ownerA | null = null;
const workflow = {
  id: "wf_1",
  jobType: "WATER_DAMAGE",
  experienceLevel: "EXPERIENCED",
  currentStepOrder: 1,
  totalSteps: 1,
  completedSteps: 0,
  skippedSteps: 0,
  isReadyToSubmit: false,
  submissionScore: null,
  evidenceItems: [],
  steps: [
    {
      id: "step_1",
      stepOrder: 1,
      stepKey: "moisture_survey",
      stepTitle: "Moisture survey",
      stepDescription: null,
      stepDescriptionShort: null,
      requiredEvidenceClasses: JSON.stringify(["PHOTO_DAMAGE"]),
      optionalEvidenceClasses: null,
      minimumEvidenceCount: 1,
      isMandatory: true,
      riskTier: 1,
      escalationNote: null,
      status: "IN_PROGRESS",
    },
  ],
};

async function capturePhoto(answers: Array<() => Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/auth/offline-context") return json({ owner: signedIn });
      if (url.endsWith("/evidence") && init?.method === "POST") {
        return (answers.shift() as () => Response)();
      }
      if (url.endsWith("/workflow")) return json({ workflow });
      if (/\/api\/inspections\/[^/]+$/.test(url)) {
        return json({
          inspection: { inspectionNumber: "NIR-1", propertyAddress: "1 Test St", status: "CLOSED" },
        });
      }
      return json({});
    }),
  );
  await act(async () => {
    render(
      <Suspense fallback={null}>
        <CaptureWorkflowPage params={Promise.resolve({ id: "done" })} />
      </Suspense>,
    );
  });
  await screen.findByText(/Required Evidence/);
  fireEvent.click(
    screen
      .getAllByRole("button")
      .find((button) => /^\s*capture\s*$/i.test(button.textContent ?? "")) as HTMLElement,
  );
  return screen.findByRole("button", { name: "Retry pending photo" });
}
const clearPhoto = async () => {
  fireEvent.click(screen.getByRole("button", { name: "Clear pending selection" }));
  await waitFor(() => expect(stable.ask).toHaveBeenCalledTimes(1));
  return stable.ask.mock.calls[0][0].title;
};

describe("RA-7968 guided capture", () => {
  it("[guided-capture] keeps a refused photo, says why, and treats it as not uploaded", async () => {
    await capturePhoto([finishedJob]);
    expect(toast.error).toHaveBeenCalledWith(REASON);
    expect(await clearPhoto()).toBe("Discard this unsaved photo?");
    expect(screen.getByRole("button", { name: "Save original copy" })).toBeInTheDocument();
  });

  it("[guided-capture] still warns when an earlier attempt may have arrived", async () => {
    const retry = await capturePhoto([() => json({ error: "down" }, 503), finishedJob]);
    fireEvent.click(retry);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(REASON));
    await screen.findByRole("button", { name: "Retry pending photo" });
    expect(await clearPhoto()).toBe("Clear photo with uncertain upload?");
  });
});

describe("RA-7968 guided capture when the account changes", () => {
  afterEach(() => {
    endOfflineSession();
    signedIn = null;
  });

  it.each([
    ["another person signs in", ownerB],
    ["the same person moves to another workspace", ownerAElsewhere],
  ])("[guided-capture] Retry sends nothing when %s, and the photo stays", async (_name, next) => {
    signedIn = ownerA;
    vi.stubGlobal("fetch", vi.fn(async () => json({ owner: signedIn })));
    setOfflineSession(ownerA.userId);
    expect(await refreshOfflineOwner()).toEqual(ownerA);
    const unused = vi.fn(() => json({}, 201));
    const retry = await capturePhoto([() => json({ error: "down" }, 503), unused]);

    if (next.userId !== ownerA.userId) endOfflineSession();
    signedIn = next;
    setOfflineSession(next.userId);
    expect(await refreshOfflineOwner()).toEqual(next);
    toast.error.mockClear();
    fireEvent.click(retry);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/account on this device changed/i)),
    );
    expect(unused).not.toHaveBeenCalled();
    await screen.findByRole("button", { name: "Retry pending photo" });
    // Only its author may throw it away; anyone may still save a copy.
    expect(screen.getByRole("button", { name: "Clear pending selection" })).toBeDisabled();
    expect(screen.getByTestId("draft-author-notice")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save original copy" })).toBeEnabled();
    if (next.userId !== ownerA.userId) endOfflineSession();
    signedIn = ownerA;
    setOfflineSession(ownerA.userId);
    await act(async () => void (await refreshOfflineOwner()));
    expect(await clearPhoto()).toBe("Clear photo with uncertain upload?");
  });
});

describe("RA-7968 reading form", () => {
  it("[metadata-form] starting another capture does not drop the open entry", async () => {
    const step = { ...workflow.steps[0], requiredEvidenceClasses: JSON.stringify(["MOISTURE_READING", "AMBIENT_ENVIRONMENTAL"]) };
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url.endsWith("/workflow") ? json({ workflow: { ...workflow, steps: [step] } }) : json({ inspection: { status: "CLOSED" } })));
    await act(async () => {
      render(
        <Suspense fallback={null}>
          <CaptureWorkflowPage params={Promise.resolve({ id: "done" })} />
        </Suspense>,
      );
    });
    await screen.findByText(/Required Evidence/);
    const starts = screen.getAllByRole("button").filter((el) => /^\s*(capture|record|add|enter)\b/i.test(el.textContent ?? ""));
    expect(starts.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(starts[0]);
    await waitFor(() => expect(document.getElementById("metadata-location")).toBeInTheDocument());
    fireEvent.change(document.getElementById("metadata-location") as HTMLElement, { target: { value: "Lounge" } });
    fireEvent.click(starts[1]);
    await act(async () => {});
    expect(document.getElementById("metadata-location")).toHaveValue("Lounge");
  });

  it("[metadata-form] keeps the entry, so Retry sends the same capture time and content", async () => {
    const refused = await finishedJob().json();
    const submit = vi.fn(async (_draft: MetadataEvidenceDraft) => ({
      ok: false,
      status: 423,
      data: refused,
      idempotencyKey: "k",
      mayHaveSaved: false,
    }));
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
    fireEvent.click(screen.getByRole("button", { name: "Save entry" }));
    expect(await screen.findByText(new RegExp(REASON))).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls[1][0]).toBe(submit.mock.calls[0][0]);
    expect(document.getElementById("metadata-location")).toHaveValue("Lounge");
  });
});
