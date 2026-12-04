// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

// RA-8878: the report form renders its fields from initialFormData once, at
// mount, and replaces typed values when that data changes. So the page must
// not show the form while the job's prefill is still on its way, or the
// prefill (now carrying the client's name and contact) would overwrite what
// the technician typed. A prefill that hangs is abandoned after 8 seconds.

const notification = vi.hoisted(() => Object.assign(vi.fn(), {
  error: vi.fn(), success: vi.fn(), loading: vi.fn(), dismiss: vi.fn(),
}));

// One instance per URL, as Next.js gives for an unchanged URL: the page loads
// the prefill in an effect keyed on it, so a fresh object on every render
// would make the test re-fetch forever. A test "navigates" by replacing it.
const url = vi.hoisted(() => ({ params: new URLSearchParams("inspectionId=insp-1") }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => url.params,
}));
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { id: "synthetic-owner" } }, update: vi.fn() }) }));
vi.mock("react-hot-toast", () => ({ default: notification }));
vi.mock("@/lib/capacitor", () => ({ isCapacitorIOS: () => false }));
vi.mock("@/components/AiOwnershipPreGenerateNotice", () => ({ default: () => null }));
vi.mock("@/components/ReportWorkflow", () => ({
  // Stands in for the form: one input showing the client name the page hands
  // it. The real form also copies a changed initialFormData over its fields
  // (InitialDataEntryForm), so the current prop is what the technician sees.
  default: ({ initialFormData }: { initialFormData?: { clientName?: string } }) => (
    <input aria-label="Client name" readOnly value={initialFormData?.clientName ?? ""} />
  ),
}));

import NewReportPage from "@/app/dashboard/reports/new/page";

// The page clears its saved report id from localStorage. On Node 25 and later
// Node's own localStorage global (undefined without --localstorage-file)
// hides jsdom's, so the test brings its own in-memory store.
function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() { return items.size; },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => Array.from(items.keys())[index] ?? null,
    removeItem: (key) => { items.delete(key); },
    setItem: (key, value) => { items.set(key, String(value)); },
  };
}

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
  url.params = new URLSearchParams("inspectionId=insp-1");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.useRealTimers();
});

const PREFILL = {
  inspectionNumber: "NIR-2026-12-0001",
  lawJurisdiction: "AU",
  fields: { propertyPostcode: "4000", clientName: "Example Client Pty Ltd" },
  filled: ["propertyPostcode", "clientName"],
};

function json(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body };
}

/** Answers every page check; the prefill request is left to `prefill`. */
function stubFetch(prefill: (signal?: AbortSignal, url?: string) => Promise<unknown>) {
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    if (url.includes("/report-prefill")) return prefill(init?.signal ?? undefined, url);
    if (url === "/api/reports/check-credits") return Promise.resolve(json({ allowed: true }));
    if (url === "/api/onboarding/status") return Promise.resolve(json({ isComplete: true, steps: {} }));
    if (url === "/api/user/profile") return Promise.resolve(json({ profile: { subscriptionStatus: "ACTIVE" } }));
    return Promise.resolve(json({}));
  }));
}

describe("new report page waits for the job's prefill (RA-8878)", () => {
  it("shows no form until the prefill arrives, then shows it filled", async () => {
    let release: (value: unknown) => void = () => {};
    stubFetch(() => new Promise((resolve) => { release = resolve; }));
    await act(async () => { render(<NewReportPage />); });

    expect(screen.queryByLabelText("Client name")).not.toBeInTheDocument();
    expect(screen.getByText("Loading job details…")).toBeInTheDocument();

    await act(async () => { release(json(PREFILL)); });
    expect(await screen.findByLabelText("Client name")).toHaveValue("Example Client Pty Ltd");
  });

  it("shows the form after a failed prefill", async () => {
    stubFetch(() => Promise.resolve(json({ error: "x" }, 500)));
    await act(async () => { render(<NewReportPage />); });
    expect(await screen.findByLabelText("Client name")).toHaveValue("");
  });

  it("gives up on a prefill that hangs after 8 seconds and shows the form", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    let aborted = false;
    stubFetch((signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => {
        aborted = true;
        reject(new DOMException("aborted", "AbortError"));
      });
    }));
    await act(async () => { render(<NewReportPage />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(7_900); });
    expect(screen.queryByLabelText("Client name")).not.toBeInTheDocument();

    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(aborted).toBe(true);
    expect(screen.getByLabelText("Client name")).toHaveValue("");
  });

  it("says when the client could not be loaded", async () => {
    stubFetch(() => Promise.resolve(json({
      ...PREFILL,
      fields: { propertyPostcode: "4000" },
      filled: ["propertyPostcode"],
      unavailable: ["client"],
    })));
    await act(async () => { render(<NewReportPage />); });
    await screen.findByLabelText("Client name");
    expect(notification.error).toHaveBeenCalledWith(
      "Client details could not be loaded; check them before generating.",
    );
  });

  // Codex discovery, RA-8878: the prefill belongs to one job. When the same
  // page moves to another job, nothing from the first job may reach the form.
  function clientFor(name: string) {
    return json({ ...PREFILL, fields: { clientName: name }, filled: ["clientName"] });
  }

  function goTo(inspectionId: string, rerender: (ui: React.ReactElement) => void) {
    url.params = new URLSearchParams(`inspectionId=${inspectionId}`);
    rerender(<NewReportPage />);
  }

  it("moving to another job waits for it and never shows the first job's client", async () => {
    stubFetch((_signal, url) => url?.includes("insp-1")
      ? Promise.resolve(clientFor("Client A Pty Ltd"))
      : new Promise(() => {}));
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(<NewReportPage />); });
    expect(await screen.findByLabelText("Client name")).toHaveValue("Client A Pty Ltd");

    await act(async () => { goTo("insp-2", view.rerender); });
    expect(screen.queryByLabelText("Client name")).not.toBeInTheDocument();
    expect(screen.getByText("Loading job details…")).toBeInTheDocument();
  });

  it("a failed load for the second job shows an empty form, not the first job's client", async () => {
    stubFetch((_signal, url) => Promise.resolve(url?.includes("insp-1")
      ? clientFor("Client A Pty Ltd")
      : json({ error: "Inspection not found" }, 404)));
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(<NewReportPage />); });
    expect(await screen.findByLabelText("Client name")).toHaveValue("Client A Pty Ltd");

    await act(async () => { goTo("insp-2", view.rerender); });
    expect(await screen.findByLabelText("Client name")).toHaveValue("");
  });

  it("a late answer for the first job never replaces the second job's client", async () => {
    let releaseA: (value: unknown) => void = () => {};
    let releaseB: (value: unknown) => void = () => {};
    stubFetch((_signal, url) => new Promise((resolve) => {
      if (url?.includes("insp-1")) releaseA = resolve; else releaseB = resolve;
    }));
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(<NewReportPage />); });
    await act(async () => { goTo("insp-2", view.rerender); });

    await act(async () => { releaseB(clientFor("Client B Pty Ltd")); });
    expect(await screen.findByLabelText("Client name")).toHaveValue("Client B Pty Ltd");

    await act(async () => { releaseA(clientFor("Client A Pty Ltd")); });
    expect(screen.getByLabelText("Client name")).toHaveValue("Client B Pty Ltd");
  });

  // Codex verdict round 1, RA-8878: the same kind, one level up. Every value
  // the form starts from belongs to one visit of one URL.
  it("returning to a job waits for its fresh answer, not the first visit's", async () => {
    let visitsToA = 0;
    stubFetch((_signal, url) => {
      if (url?.includes("insp-1")) {
        visitsToA += 1;
        return visitsToA === 1 ? Promise.resolve(clientFor("Client A Pty Ltd")) : new Promise(() => {});
      }
      return new Promise(() => {});
    });
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(<NewReportPage />); });
    expect(await screen.findByLabelText("Client name")).toHaveValue("Client A Pty Ltd");
    // Leave for job B before it answers, then come back to A.
    await act(async () => { goTo("insp-2", view.rerender); });

    await act(async () => { goTo("insp-1", view.rerender); });
    expect(screen.queryByLabelText("Client name")).not.toBeInTheDocument();
    expect(screen.getByText("Loading job details…")).toBeInTheDocument();
  });

  it("interview data from an earlier URL never fills the form for a job", async () => {
    stubFetch(() => Promise.resolve(clientFor("Job Client B Pty Ltd")));
    url.params = new URLSearchParams();
    url.params.set("interviewData", encodeURIComponent(JSON.stringify({ clientName: "Interview Client A" })));
    url.params.set("interviewMetadata", encodeURIComponent(JSON.stringify({ fieldsCount: 1 })));
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(<NewReportPage />); });
    expect(await screen.findByLabelText("Client name")).toHaveValue("Interview Client A");

    await act(async () => { goTo("insp-2", view.rerender); });
    expect(await screen.findByLabelText("Client name")).toHaveValue("Job Client B Pty Ltd");
  });
});
