// @vitest-environment jsdom
/**
 * RA-9008 - a biohazard job opens the capture setup on the trauma list.
 *
 * Starting a workflow fixes its job type for good (one row per job), so the
 * picker's starting value matters: a technician who taps "Begin guided
 * capture" without looking must not bind a biohazard job to the water steps.
 * These render the real page with fetch mocked; nothing else in the page is
 * replaced except panels that need their own server calls.
 */
import "@testing-library/jest-dom/vitest";
import { Suspense } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const toast = vi.hoisted(() =>
  Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
);
vi.mock("react-hot-toast", () => ({ default: toast }));
// Stable objects: the page lists the router in an effect's dependencies.
const stable = vi.hoisted(() => ({
  router: { push: () => {}, replace: () => {}, refresh: () => {} },
  session: { data: { user: { id: "user_1" } } },
}));
vi.mock("next/navigation", () => ({ useRouter: () => stable.router }));
vi.mock("next-auth/react", () => ({ useSession: () => stable.session }));
vi.mock("@/components/providers/CapacitorProvider", () => ({
  useCapacitor: () => ({ isNative: false }),
}));
vi.mock("@/components/ConfirmDialog", () => ({
  useConfirmDialog: () => ({ ask: vi.fn(), Mount: () => null }),
}));
vi.mock("@/lib/offline/inspection-store", () => ({
  getQueuedDraftCount: vi.fn(async () => 0),
}));
vi.mock("@/components/inspections/adaptive-guidance-panel", () => ({
  AdaptiveGuidancePanel: () => null,
}));
vi.mock("@/components/inspections/submission-gate-panel", () => ({
  SubmissionGatePanel: () => null,
}));
vi.mock("@/components/inspections/field-evidence-checklist-panel", () => ({
  FieldEvidenceChecklistPanel: () => null,
}));

import CaptureWorkflowPage from "../page";

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Renders the page for a job with no workflow yet, of the given claim type. */
async function renderSetup(claimType: string | null) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (url.endsWith("/workflow") && method === "POST") {
      // Refuse, so the page stays on the setup screen after the click.
      return json(409, { error: "test stop" });
    }
    if (url.endsWith("/workflow")) return json(200, { workflow: null });
    if (/\/api\/inspections\/[^/]+$/.test(url)) {
      return json(200, {
        inspection: {
          inspectionNumber: "NIR-TEST-9008",
          propertyAddress: "1 Test St",
          status: "DRAFT",
          claimType,
        },
      });
    }
    return json(200, {});
  });
  vi.stubGlobal("fetch", fetchMock);
  await act(async () => {
    render(
      <Suspense fallback={null}>
        <CaptureWorkflowPage params={Promise.resolve({ id: "insp_9008" })} />
      </Suspense>,
    );
  });
  await screen.findByText("Begin guided capture");
  return fetchMock;
}

function startBody(fetchMock: ReturnType<typeof vi.fn>) {
  const call = fetchMock.mock.calls.find(
    ([url, init]) =>
      String(url).endsWith("/workflow") &&
      (init as RequestInit | undefined)?.method === "POST",
  );
  expect(call, "no POST /workflow was sent").toBeDefined();
  return JSON.parse(String((call![1] as RequestInit).body));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("capture setup picker default (RA-9008)", () => {
  it("opens a biohazard job on Trauma & Biohazard and starts it as that type", async () => {
    const fetchMock = await renderSetup("BIOHAZARD");
    expect(screen.getByRole("combobox")).toHaveTextContent("Trauma & Biohazard");

    await act(async () => {
      fireEvent.click(screen.getByText("Begin guided capture"));
    });
    expect(startBody(fetchMock).jobType).toBe("TRAUMA_BIOHAZARD");
  });

  it("leaves every other job on the existing default", async () => {
    const fetchMock = await renderSetup("WATER");
    expect(screen.getByRole("combobox")).toHaveTextContent("Water Damage");

    await act(async () => {
      fireEvent.click(screen.getByText("Begin guided capture"));
    });
    expect(startBody(fetchMock).jobType).toBe("WATER_DAMAGE");
  });

  it("does not guess from an empty claim type", async () => {
    await renderSetup(null);
    expect(screen.getByRole("combobox")).toHaveTextContent("Water Damage");
  });
});
