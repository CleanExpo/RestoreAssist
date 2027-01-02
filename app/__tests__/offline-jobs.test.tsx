// @vitest-environment jsdom
/** The jobs kept on a device: what may be saved against them, and who sees them. */
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { installFakeIndexedDB } from "@/lib/__tests__/helpers/fake-indexeddb";

const A = { userId: "user-a", organizationId: "org-a", workspaceId: "ws-a", workspaceOwnerId: "user-a" };
const reading = { location: "Wall", surfaceType: "timber", depth: "Surface", recordedAt: "2026-12-01T00:00:00Z" };
const pack = (id: string) => ({
  id, inspectionNumber: `NIR-${id}`, propertyAddress: `${id} Example St`, status: "SUBMITTED", locations: [],
  recentReadings: [{ ...reading, moistureLevel: 22, unit: "WME" }],
});

let uninstall: () => void;
let signedIn: boolean;
let asked: string[][];
let packsAnswer: number;
type Boundary = typeof import("@/lib/offline/account-boundary");
type Packs = typeof import("@/lib/offline/job-pack");
type Queue = typeof import("@/lib/nir-sync-queue");
let boundary: Boundary;
let packs: Packs;
let queue: Queue;

beforeEach(async () => {
  vi.doMock("react-hot-toast", () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));
  uninstall = installFakeIndexedDB();
  signedIn = true;
  asked = [];
  packsAnswer = 200;
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    if (input === "/api/auth/offline-context") {
      return new Response(JSON.stringify({ owner: A }), { status: signedIn ? 200 : 401 });
    }
    if (input.startsWith("/api/field/job-packs")) {
      const ids = new URL(input, "http://x").searchParams.get("ids")!.split(",");
      asked.push(ids);
      const status = asked.length > 1 ? packsAnswer : 200;
      return new Response(JSON.stringify({ data: { packs: ids.map(pack), fetchedAt: new Date().toISOString() } }), { status });
    }
    return new Response("{}", { status: 404 });
  }));
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: { request: vi.fn(async (_n, _o, work) => work()) },
  });
  await load();
  boundary.setOfflineSession(A.userId);
  await boundary.refreshOfflineOwner();
  await new Promise((r) => setTimeout(r, 0));
});

/** As when the app is opened: nothing is remembered but what the device kept. */
async function load() {
  vi.resetModules();
  boundary = await import("@/lib/offline/account-boundary");
  packs = await import("@/lib/offline/job-pack");
  queue = await import("@/lib/nir-sync-queue");
}

afterEach(() => {
  cleanup();
  uninstall();
  vi.unstubAllGlobals();
});

const kept = async () => (await packs.listJobPacks(A)).map((p) => p.pack.id).sort();
const stored = async () => {
  await boundary.refreshOfflineOwner();
  boundary.setOfflineSession(A.userId);
  await boundary.refreshOfflineOwner();
  return queue.getPendingEntries("1");
};
const open = async () => {
  const { OfflineJobs } = await import("@/app/offline/OfflineJobs");
  render(<OfflineJobs />);
};

describe("the jobs kept on a device", () => {
  it("are all of those on the list, however many", async () => {
    const ids = Array.from({ length: 45 }, (_, i) => `job${i}`);
    await packs.refreshJobPacks(A, ids);
    expect(asked.map((batch) => batch.length)).toEqual([20, 20, 5]);
    expect(await kept()).toEqual([...ids].sort());
  });

  it("lose none, and gain what was read, when only part of the list could be", async () => {
    await packs.saveJobPacks(A, [pack("before")], new Date().toISOString());
    packsAnswer = 500;
    await packs.refreshJobPacks(A, Array.from({ length: 25 }, (_, i) => `job${i}`));
    expect(await kept()).toEqual(["before", ...Array.from({ length: 20 }, (_, i) => `job${i}`)].sort());
  });

  it("go once none are left on the list", async () => {
    await packs.saveJobPacks(A, [pack("before")], new Date().toISOString());
    await packs.refreshJobPacks(A, []);
    expect(await kept()).toEqual([]);
  });
});

describe("the offline page", () => {
  beforeEach(async () => {
    await packs.saveJobPacks(A, [pack("1")], new Date().toISOString());
    await load();
  });

  it("doesn't save an empty reading as 0", async () => {
    await open();
    fireEvent.click(await screen.findByRole("button", { name: /1 Example St/ }));
    fireEvent.change(screen.getByLabelText("Location"), { target: { value: "Wall" } });
    const save = screen.getByRole("button", { name: /Save reading/ });
    fireEvent.click(save);
    expect(await screen.findByText("Enter a location and a reading from 0 to 100.")).toBeInTheDocument();
    expect(await queue.countQueuedForOwner(A, "1")).toBe(0);

    fireEvent.change(screen.getByLabelText("Reading"), { target: { value: "0" } });
    fireEvent.click(save);
    expect(await screen.findByText("Choose the scale the meter was on.")).toBeInTheDocument();
    expect(await queue.countQueuedForOwner(A, "1")).toBe(0);

    fireEvent.change(screen.getByLabelText("Scale on the meter"), { target: { value: "WME" } });
    fireEvent.click(save);
    expect(await screen.findByText(/Saved on this device/)).toBeInTheDocument();
    expect(await queue.countQueuedForOwner(A, "1")).toBe(1);
    const [entry] = await stored();
    expect(entry.payload).toMatchObject({ moistureLevel: 0, unit: "WME" });
    expect(screen.getByLabelText("Scale on the meter")).toHaveValue("WME");
  });

  it("says which meter scale a reading was taken on", async () => {
    await open();
    fireEvent.click(await screen.findByRole("button", { name: /1 Example St/ }));
    expect(screen.getByText(/^Wall:/)).toHaveTextContent("Wall: 22% WME (timber)");
  });

  it("says when a save needs checking, and not to enter it again", async () => {
    vi.spyOn(queue, "countStoppedForOwner").mockResolvedValue(1);
    await open();
    fireEvent.click(await screen.findByRole("button", { name: /1 Example St/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/1 save needs checking.*Don't enter it again/);
  });

  it("shows nothing once the server says the session is over", async () => {
    signedIn = false;
    await open();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(/Example St/)).toBeNull();
  });

  it("takes the jobs away when the session turns out to be over", async () => {
    await open();
    expect(await screen.findByText(/Example St/)).toBeInTheDocument();
    signedIn = false;
    await act(async () => { window.dispatchEvent(new Event("online")); });
    await waitFor(() => expect(screen.queryByText(/Example St/)).toBeNull());
  });
});
