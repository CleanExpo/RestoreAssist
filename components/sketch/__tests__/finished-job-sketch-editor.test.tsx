// @vitest-environment jsdom
/**
 * RA-7968 - the floor plan editor on a finished job.
 *
 * Real editor, real offline queue; only the drawing canvas is stubbed.
 */
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentType, ForwardedRef } from "react";
import type { FabricCanvasRef } from "../SketchCanvas";
import { bootQueues, finishedJob, json, ownerA, ownerAElsewhere, ownerB } from "@/lib/__tests__/helpers/finished-job-queues";

const REASON = "This job is finished.";
const probe = vi.hoisted(() => ({ json: { objects: [] } as Record<string, unknown> }));
const toast = vi.hoisted(() =>
  Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), loading: vi.fn(), dismiss: vi.fn() }),
);
vi.mock("react-hot-toast", () => ({ default: toast, toast, Toaster: () => null }));

vi.mock("next/dynamic", async () => {
  const React = await import("react");
  return {
    default: (loader: () => Promise<{ default: ComponentType<Record<string, unknown>> }>) => {
      let Loaded: ComponentType<Record<string, unknown>> | null = null;
      const pending = loader().then((mod) => {
        Loaded = (mod.default ?? mod) as ComponentType<Record<string, unknown>>;
      });
      return React.forwardRef(function DynamicSketch(
        props: Record<string, unknown>,
        ref: ForwardedRef<unknown>,
      ) {
        const [, setTick] = React.useState(0);
        React.useEffect(() => {
          let live = true;
          void pending.then(() => live && setTick((n) => n + 1));
          return () => {
            live = false;
          };
        }, []);
        return Loaded ? React.createElement(Loaded, { ...props, ref }) : null;
      });
    },
  };
});

vi.mock("../SketchCanvas", async () => {
  const React = await import("react");
  const SketchCanvas = React.forwardRef(function SketchCanvasStub(
    props: { onReady?: (canvas: FabricCanvasRef) => void; onModified?: () => void },
    ref: React.ForwardedRef<FabricCanvasRef>,
  ) {
    React.useEffect(() => {
      const canvas = {
        toJSON: () => probe.json,
        loadFromJSON: async (data: Record<string, unknown>) => {
          probe.json = data;
        },
        toDataURL: () => "data:image/png;base64,stub",
        clear: () => {},
        getFabricCanvas: () => ({ viewportTransform: [1, 0, 0, 1, 0, 0], getObjects: () => [] }),
        zoomBy: () => ({ zoom: 1, panX: 0, panY: 0 }),
        resetViewport: () => ({ zoom: 1, panX: 0, panY: 0 }),
        saveState: () => {},
        undo: () => {},
        redo: () => {},
        canUndo: false,
        canRedo: false,
        refreshWallBands: () => {},
      } as unknown as FabricCanvasRef;
      if (ref && typeof ref !== "function") ref.current = canvas;
      props.onReady?.(canvas);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return React.createElement(
      "button",
      { type: "button", "data-testid": "draw", onClick: () => props.onModified?.() },
      "Draw",
    );
  });
  return { default: SketchCanvas };
});

const room = {
  type: "polygon",
  left: 0,
  top: 0,
  points: [
    { x: 0, y: 0 },
    { x: 300, y: 0 },
    { x: 300, y: 300 },
  ],
  data: { type: "room", id: "room-1", label: "Kitchen", provenance: "operator_measured" },
};
const stroke = (n: number) => ({ type: "path", path: [["M", 0, n]], data: { type: "freehand", n } });
const PHOTO = { id: "ph1", url: "https://files/a.jpg", description: "Damp wall", mimeType: "image/jpeg" };
/** In the form the server sends; anything else is ignored. */
const REVISION = "a".repeat(64);
const SLOW = { timeout: 6_000 };

type App = Awaited<ReturnType<typeof bootQueues>>;
let app: App;
/** What each kind of save answers. Tests change these as the job changes. */
let saveReply: () => Response | Promise<Response>;
let photoReply: () => Response;
let pinReply: () => Response;
let jobPhotos: unknown[];

beforeEach(async () => {
  probe.json = { objects: [] };
  toast.error.mockClear();
  saveReply = photoReply = pinReply = finishedJob;
  jobPhotos = [];
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.assign(URL, { createObjectURL: vi.fn(() => "blob:test"), revokeObjectURL: vi.fn() });
  app = await bootQueues((url, init) => {
    const post = init?.method === "POST";
    if (url.includes("/evidence-pins")) return post ? pinReply() : json({ pins: [] });
    if (post && (url.endsWith("/sketches") || url.endsWith("/sketch"))) return saveReply();
    if (url.endsWith("/sketches")) {
      return json({
        sketches: [
          { id: "srv-1", floorNumber: 0, floorLabel: "Ground Floor", sketchData: { objects: [room] } },
        ],
      });
    }
    if (url.endsWith("/photos")) return post ? photoReply() : json({ photos: jobPhotos });
    if (url.includes("/materials")) return json({ materials: [] });
    return json({});
  });
  const scans = await import("@/lib/sketch/roomplan-custody-queue");
  scans.__setRoomPlanCustodyStoreForTests(scans.createMemoryRoomPlanCustodyStore());
});
afterEach(() => {
  cleanup();
  app.uninstall();
  vi.unstubAllGlobals();
});

async function openEditor() {
  const { SketchEditorV2 } = await import("../SketchEditorV2");
  render(<SketchEditorV2 inspectionId="done" />);
  await screen.findByTestId("draw", {}, SLOW);
  await waitFor(() => expect(probe.json).toEqual({ objects: [room] }), SLOW);
}
function draw(n: number) {
  probe.json = { objects: [room, stroke(n)] };
  fireEvent.click(screen.getByTestId("draw"));
}
const parked = () => app.readings.getFailedEntries("done");
const lastStroke = (entry: { payload: unknown } | undefined) =>
  (
    entry?.payload as { sketchData: { objects: Array<{ data: { n?: number } }> } } | undefined
  )?.sketchData.objects.at(-1)?.data.n;

describe("RA-7968 floor plan editor", () => {
  it("[sketch-editor] stops sending the floor and keeps one copy with the latest edit", async () => {
    await openEditor();
    draw(1);
    expect(await screen.findByText(new RegExp(REASON), {}, SLOW)).toBeInTheDocument();
    await waitFor(async () => expect(await parked()).toHaveLength(1), SLOW);

    draw(2);
    await waitFor(async () => expect(lastStroke((await parked())[0])).toBe(2), SLOW);
    expect(await parked()).toHaveLength(1);
    expect((await parked())[0]).toMatchObject({ rejectedStatus: 423 });
    expect(await app.readings.getPendingEntries()).toHaveLength(0);
    expect(app.posts("/sketches")).toHaveLength(1);
  }, 20_000);

  it("[sketch-editor] saves again after a reopen and drops the kept copy", async () => {
    await openEditor();
    draw(1);
    const again = await screen.findByRole("button", { name: "Try saving again" }, SLOW);
    await waitFor(async () => expect(await parked()).toHaveLength(1), SLOW);
    saveReply = () => json({ id: "srv-1", revision: REVISION }, 201);
    fireEvent.click(again);
    await waitFor(async () => expect(await parked()).toHaveLength(0), SLOW);
    await waitFor(() => expect(screen.queryByText(new RegExp(REASON))).not.toBeInTheDocument(), SLOW);
    expect(app.posts("/sketches")).toHaveLength(2);
  }, 20_000);

  it("[sketch-editor] starts saving again when the kept copy is retried and accepted", async () => {
    await openEditor();
    draw(1);
    await waitFor(async () => expect(await parked()).toHaveLength(1), SLOW);
    saveReply = () => json({ id: "srv-1", revision: REVISION }, 201);
    await app.readings.retryFailedEntry((await parked())[0].id);
    await waitFor(() => expect(screen.queryByText(new RegExp(REASON))).not.toBeInTheDocument(), SLOW);
    const before = app.posts("/sketches").length;
    draw(3);
    await waitFor(() => expect(app.posts("/sketches").length).toBeGreaterThan(before), SLOW);
    expect(await parked()).toHaveLength(0);
  }, 20_000);

  it("[sketch-editor] sends nothing again when the accepted copy is already the latest", async () => {
    await openEditor();
    draw(1);
    await waitFor(async () => expect(await parked()).toHaveLength(1), SLOW);
    saveReply = () => json({ id: "srv-1", revision: REVISION }, 201);
    await app.readings.retryFailedEntry((await parked())[0].id);
    await waitFor(() => expect(screen.queryByText(new RegExp(REASON))).not.toBeInTheDocument(), SLOW);
    await new Promise((done) => setTimeout(done, 300));
    expect(app.posts("/sketches")).toHaveLength(2);
  }, 20_000);

  it("[sketch-editor] does not count a held floor plan as waiting to send", async () => {
    await openEditor();
    draw(1);
    await screen.findByText(new RegExp(REASON), {}, SLOW);
    await waitFor(async () => expect(await parked()).toHaveLength(1), SLOW);
    await new Promise((done) => setTimeout(done, 200));
    expect(screen.queryByText(/syncs when online/)).not.toBeInTheDocument();
    expect(await screen.findByText(/Sync failed: 1/, {}, SLOW)).toBeInTheDocument();
  }, 20_000);

  it("[sketch-editor] files a slow save under the person who drew it", async () => {
    await openEditor();
    let release: (reply: Response) => void = () => {};
    saveReply = () => new Promise<Response>((done) => (release = done));
    draw(1);
    await waitFor(() => expect(app.posts("/sketches")).toHaveLength(1), SLOW);
    const save = vi.spyOn(app.readings, "enqueueSketchSave");
    await app.signInAs(ownerB);
    release(json({ error: "down" }, 503));
    await waitFor(() => expect(save).toHaveBeenCalled(), SLOW);
    await save.mock.results[0].value;
    expect(await app.readings.getPendingEntries("done")).toHaveLength(0);
    await app.signInAs(ownerA);
    expect(lastStroke((await app.readings.getPendingEntries("done"))[0])).toBe(1);
  }, 20_000);

  it("[sketch-editor] files an edit not sent yet under its author before the next person draws", async () => {
    saveReply = () => json({ id: "srv-1", revision: REVISION }, 201);
    await openEditor();
    const save = vi.spyOn(app.readings, "enqueueSketchSave");
    draw(1);
    await app.signInAs(ownerB);
    // At once, inside the save delay: B's save must not replace A's.
    draw(2);
    await waitFor(() => expect(app.posts("/sketches")).toHaveLength(1), SLOW);
    expect(save).toHaveBeenCalledTimes(1);
    await save.mock.results[0].value;
    expect(await app.readings.getPendingEntries("done")).toHaveLength(0);
    await app.signInAs(ownerA);
    expect(lastStroke((await app.readings.getPendingEntries("done"))[0])).toBe(1);
  }, 20_000);

  it("[sketch-editor] clears the last person's failed saves as soon as the account changes", async () => {
    await openEditor();
    draw(1);
    fireEvent.click(await screen.findByText(/Sync failed: 1/, {}, SLOW));
    expect(await screen.findByRole("button", { name: /^Export$/ })).toBeInTheDocument();
    await app.signInAs(ownerB);
    await waitFor(() => expect(screen.queryByText(/Sync failed: 1/)).not.toBeInTheDocument(), {
      timeout: 1_000,
    });
  }, 20_000);

  it("[homeowner-sketch] stops sending after a refusal until asked to try again", async () => {
    const { SketchEditorV2 } = await import("../SketchEditorV2");
    render(<SketchEditorV2 captureToken="tok" />);
    await screen.findByTestId("draw", {}, SLOW);
    draw(1);
    await screen.findByText(new RegExp(REASON), {}, SLOW);
    draw(2);
    await new Promise((done) => setTimeout(done, 2_200));
    expect(app.posts("/capture/tok/sketch")).toHaveLength(1);
    expect(screen.getByText(new RegExp(REASON))).toBeInTheDocument();
  }, 20_000);

  it("[homeowner-sketch] shows the server's message and keeps the drawing", async () => {
    const { SketchEditorV2 } = await import("../SketchEditorV2");
    render(<SketchEditorV2 captureToken="tok" />);
    await screen.findByTestId("draw", {}, SLOW);
    draw(1);
    expect(await screen.findByText(new RegExp(REASON), {}, SLOW)).toHaveTextContent(
      /drawing is still on this screen/,
    );
    expect(probe.json).toEqual({ objects: [room, stroke(1)] });
    saveReply = () => json({ id: "srv-1" }, 201);
    fireEvent.click(screen.getByRole("button", { name: "Try saving again" }));
    await waitFor(() => expect(screen.queryByText(new RegExp(REASON))).not.toBeInTheDocument(), SLOW);
    expect(app.posts("/capture/tok/sketch")).toHaveLength(2);
  }, 20_000);
});

describe("RA-7968 photo pins", () => {
  async function tapPlan() {
    await openEditor();
    const advanced = screen.queryByRole("button", { name: "Advanced draw" });
    if (advanced) fireEvent.click(advanced);
    fireEvent.click(await screen.findByRole("button", { name: /^Photo/ }));
    fireEvent.click(screen.getByTestId("sketch-evidence-layer"), { clientX: 50, clientY: 60 });
  }

  it("[sketch-pin] keeps a refused photo with the reason, Retry and a copy to save", async () => {
    await tapPlan();
    const input = screen
      .getByTestId("sketch-evidence-layer")
      .querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File([new Uint8Array([0xff, 0xd8])], "pin.jpg", { type: "image/jpeg" })] },
    });
    expect(await screen.findByText(new RegExp(REASON), {}, SLOW)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry photo pin" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Save original copy" }));
    expect(URL.createObjectURL).toHaveBeenCalledWith(expect.objectContaining({ name: "pin.jpg" }));
  }, 20_000);

  it.each(["Clear pending selection", "Clear pending pin"])("[sketch-pin] %s waits for the person who placed it", async (clear) => {
    jobPhotos = [PHOTO];
    await tapPlan();
    if (clear === "Clear pending pin") {
      fireEvent.click(await screen.findByRole("button", { name: "Use existing photo: Damp wall" }, SLOW));
    } else {
      const input = screen
        .getByTestId("sketch-evidence-layer")
        .querySelector('input[type="file"]') as HTMLInputElement;
      fireEvent.change(input, {
        target: { files: [new File([new Uint8Array([0xff, 0xd8])], "pin.jpg", { type: "image/jpeg" })] },
      });
    }
    await waitFor(() => expect(screen.getByRole("button", { name: clear })).toBeEnabled(), SLOW);
    await app.signInAs(ownerB);
    await waitFor(() => expect(screen.getByRole("button", { name: clear })).toBeDisabled());
    expect(screen.getByTestId("draft-author-notice")).toBeInTheDocument();
    await app.signInAs(ownerA);
    await waitFor(() => expect(screen.getByRole("button", { name: clear })).toBeEnabled());
  }, 20_000);

  it("[sketch-pin] keeps a refused pin and shows the server's reason", async () => {
    jobPhotos = [PHOTO];
    await tapPlan();
    fireEvent.click(await screen.findByRole("button", { name: "Use existing photo: Damp wall" }, SLOW));
    expect(await screen.findByText(new RegExp(REASON), {}, SLOW)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry existing photo pin" })).toBeEnabled();
  }, 20_000);

  it.each([
    ["another person signs in", () => app.signInAs(ownerB)],
    ["the same person moves to another workspace", () => app.moveTo(ownerAElsewhere)],
  ])("[sketch-pin] Retry sends nothing when %s", async (_name, change) => {
    jobPhotos = [PHOTO];
    await tapPlan();
    fireEvent.click(await screen.findByRole("button", { name: "Use existing photo: Damp wall" }, SLOW));
    const retry = await screen.findByRole("button", { name: "Retry existing photo pin" }, SLOW);
    await waitFor(() => expect(retry).toBeEnabled(), SLOW);
    expect(app.posts("/evidence-pins")).toHaveLength(1);
    pinReply = () => json({ pin: { id: "p1" } }, 201);
    await change();
    fireEvent.click(screen.getByRole("button", { name: "Retry existing photo pin" }));
    expect(await screen.findByText(/account on this device changed/i, {}, SLOW)).toBeInTheDocument();
    expect(app.posts("/evidence-pins")).toHaveLength(1);
  }, 20_000);
});
