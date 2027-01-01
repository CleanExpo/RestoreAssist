// @vitest-environment jsdom
/** RA-7968 - a finished-job refusal never loses what the technician captured. */
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bootQueues,
  finishedJob,
  json,
  otherLocked,
  ownerA,
  ownerB,
  type Reply,
} from "@/lib/__tests__/helpers/finished-job-queues";

vi.mock("react-hot-toast", () => ({
  default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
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
beforeEach(() => {
  Object.assign(URL, {
    createObjectURL: vi.fn(() => "blob:test"),
    revokeObjectURL: vi.fn(),
  });
});
afterEach(() => {
  cleanup();
  uninstall?.();
  uninstall = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function boot(reply: Reply) {
  const app = await bootQueues(reply);
  uninstall = app.uninstall;
  return app;
}
type App = Awaited<ReturnType<typeof boot>>;

const down = () => json({ error: "down" }, 503);
const setOnline = (value: boolean) =>
  Object.defineProperty(navigator, "onLine", { configurable: true, value });
const savedPhotos = (app: App) => app.photos.getQueuedEvidenceForInspection("done");
const savedReadings = (app: App) => app.readings.getPendingEntries("done");

function choosePhoto(name = "room.jpg") {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  const file = new File([new Uint8Array([0xff, 0xd8, 0xff])], name, { type: "image/jpeg" });
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  fireEvent.change(input);
}

describe("RA-7968 camera button", () => {
  async function takePhoto() {
    const { CapturePhotoFab } = await import("../CapturePhotoFab");
    render(<CapturePhotoFab inspectionId="done" inspectionStatus="CLOSED" />);
    choosePhoto();
    fireEvent.click(await screen.findByRole("button", { name: "Save photo" }));
  }

  it("[camera-button] saves a refused photo on the device, marked, and closes the window", async () => {
    const app = await boot(() => finishedJob());
    await takePhoto();
    await waitFor(async () => expect(await savedPhotos(app)).toHaveLength(1));
    const [entry] = await savedPhotos(app);
    expect(entry.finishedJobRefusal).toBe(true);
    expect(entry.postAttemptedAt).toBeUndefined();
    expect(await app.photos.getQueuedEvidenceCount(true)).toBe(0);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Save photo" })).not.toBeInTheDocument(),
    );
  });

  it("[camera-button] keeps the window open, and Cancel asks first, when the device cannot save it", async () => {
    const app = await boot(() => finishedJob());
    const save = vi
      .spyOn(app.photos, "queueEvidenceUpload")
      .mockRejectedValue(new Error("Device storage full"));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await takePhoto();
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save photo" })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Save photo" })).toBeInTheDocument();
  });

  it("[camera-button] records that an unanswered upload may have arrived", async () => {
    const app = await boot(down);
    await takePhoto();
    await waitFor(async () => expect(await savedPhotos(app)).toHaveLength(1));
    expect((await savedPhotos(app))[0]).toMatchObject({ postAttemptedAt: expect.any(String) });
  });

  it("[camera-button] does not park a photo for a preview refusal", async () => {
    const app = await boot(() => otherLocked());
    await takePhoto();
    await waitFor(() => expect(app.posts("/photos")).toHaveLength(1));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save photo" })).toBeEnabled(),
    );
    expect(await savedPhotos(app)).toHaveLength(0);
  });
});

describe("RA-7968 photo upload control", () => {
  async function upload() {
    const { InspectionPhotoUploadControl } = await import("../InspectionPhotoUploadControl");
    render(<InspectionPhotoUploadControl inspectionId="done" onVerified={vi.fn()} />);
    choosePhoto();
  }

  it("[upload-control] saves a refused photo on the device, marked", async () => {
    const app = await boot(() => finishedJob());
    await upload();
    await waitFor(async () => expect(await savedPhotos(app)).toHaveLength(1));
    const [entry] = await savedPhotos(app);
    expect(entry.finishedJobRefusal).toBe(true);
    expect(entry.postAttemptedAt).toBeUndefined();
    await waitFor(() => expect(screen.queryByText(/room\.jpg/)).not.toBeInTheDocument());
  });

  it("[upload-control] remembers an unanswered upload when the retry is refused", async () => {
    let finished = false;
    const app = await boot(() => (finished ? finishedJob() : down()));
    vi.spyOn(app.photos, "queueEvidenceUpload").mockRejectedValueOnce(
      new Error("Device storage full"),
    );
    await upload();
    const retry = await screen.findByRole("button", { name: "Retry this photo" });
    await waitFor(() => expect(retry).toBeEnabled());
    finished = true;
    fireEvent.click(retry);
    await waitFor(async () => expect(await savedPhotos(app)).toHaveLength(1));
    expect((await savedPhotos(app))[0]).toMatchObject({
      finishedJobRefusal: true,
      postAttemptedAt: expect.any(String),
    });
  });
});

describe("RA-7968 quick moisture entry", () => {
  async function enterReading() {
    const { QuickMoistureEntry } = await import("@/components/mobile/QuickMoistureEntry");
    render(<QuickMoistureEntry inspectionId="done" />);
    for (const name of ["Floor - lounge", "3", "7", "Save Reading"]) {
      fireEvent.click(screen.getByRole("button", { name }));
    }
  }

  it("[quick-moisture] shows the reason and keeps the value", async () => {
    const app = await boot(() => finishedJob());
    await enterReading();
    expect(await screen.findByText("This job is finished.")).toBeInTheDocument();
    expect(screen.queryByText(/Check the value/)).not.toBeInTheDocument();
    expect(screen.getByText("37")).toBeInTheDocument();
    expect(await savedReadings(app)).toHaveLength(0);
  });

  it("[quick-moisture] times the duplicate check from the live send, only when there was one", async () => {
    const app = await boot(down);
    await enterReading();
    await waitFor(async () => expect(await savedReadings(app)).toHaveLength(1));
    expect(Date.parse((await savedReadings(app))[0].firstSentAt ?? "")).not.toBeNaN();
    cleanup();
    setOnline(false);
    await enterReading();
    await waitFor(async () => expect(await savedReadings(app)).toHaveLength(2));
    expect((await savedReadings(app)).filter((row) => row.firstSentAt)).toHaveLength(1);
  });
});

describe("RA-7968 moisture form", () => {
  async function enterReading() {
    const { MoistureReadingEntryForm } = await import("../MoistureReadingEntryForm");
    render(<MoistureReadingEntryForm inspectionId="done" onSuccess={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/^Location/i), { target: { value: "Lounge" } });
    fireEvent.change(screen.getByLabelText(/Moisture Reading/i), { target: { value: "37.4" } });
    fireEvent.click(screen.getByRole("button", { name: /Save Reading/i }));
  }

  it("[moisture-form] shows the reason and keeps the values", async () => {
    const app = await boot(() => finishedJob());
    await enterReading();
    expect(await screen.findByText("This job is finished.")).toBeInTheDocument();
    expect(screen.getByLabelText(/^Location/i)).toHaveValue("Lounge");
    expect(screen.getByLabelText(/Moisture Reading/i)).toHaveDisplayValue("37.4");
    expect(await savedReadings(app)).toHaveLength(0);
  });

  it("[moisture-form] times the duplicate check from the live send", async () => {
    const app = await boot(down);
    await enterReading();
    await waitFor(async () => expect(await savedReadings(app)).toHaveLength(1));
    expect(Date.parse((await savedReadings(app))[0].firstSentAt ?? "")).not.toBeNaN();
  });
});

describe("RA-7968 meter photo", () => {
  const reading = {
    brand: "protimeter",
    readingValue: 18.5,
    readingUnit: "WME",
    displayText: "18.5% WME",
    confidence: "high",
  };
  const meterServer =
    (moisture: Reply, photo: Reply): Reply =>
    (url, init) => {
      if (url.endsWith("/moisture")) return moisture(url, init);
      if (url.endsWith("/photos")) return photo(url, init);
      return json({ reading });
    };
  const saved = () => json({ moistureReading: { id: "r1" } }, 201);
  const location = () => screen.getByPlaceholderText(/Master bedroom — east wall/i);

  async function confirmReading() {
    const { MeterPhotoCapture } = await import("../MeterPhotoCapture");
    render(<MeterPhotoCapture inspectionId="done" mode="moisture" />);
    choosePhoto("meter.jpg");
    fireEvent.click(await screen.findByRole("button", { name: /Analyse meter photo with AI/i }));
    await screen.findByText(/Confirm Moisture Reading/i);
    fireEvent.change(location(), { target: { value: "Lounge" } });
    fireEvent.click(screen.getByRole("button", { name: /Save Reading/i }));
  }

  it("[meter-photo] shows a refused reading's reason as text and keeps the values", async () => {
    const app = await boot(meterServer(() => finishedJob(), saved));
    await confirmReading();
    expect(await screen.findByText("This job is finished.")).toBeInTheDocument();
    expect(location()).toHaveValue("Lounge");
    expect(app.posts("/photos")).toHaveLength(0);
  });

  it("[meter-photo] keeps the photo when only the photo is refused", async () => {
    await boot(meterServer(saved, () => finishedJob()));
    await confirmReading();
    expect(
      await screen.findByText(/photo not attached.*This job is finished\./),
    ).toBeInTheDocument();
    expect(location()).toHaveValue("Lounge");
  });

  it("[meter-photo] marks a queued photo as uncertain only after a live send failed", async () => {
    const app = await boot(meterServer(saved, down));
    await confirmReading();
    await screen.findByText(/photo not attached/);
    setOnline(false);
    fireEvent.click(screen.getByRole("button", { name: "Retry meter photo" }));
    await waitFor(async () => expect(await savedPhotos(app)).toHaveLength(1));
    expect((await savedPhotos(app))[0]).toMatchObject({ postAttemptedAt: expect.any(String) });
  });

  it("[meter-photo] times the reading's duplicate check from the live send, and leaves an unsent photo certain", async () => {
    const app = await boot(meterServer(down, saved));
    await confirmReading();
    await waitFor(async () => expect(await savedPhotos(app)).toHaveLength(1));
    expect(Date.parse((await savedReadings(app))[0].firstSentAt ?? "")).not.toBeNaN();
    expect((await savedPhotos(app))[0].postAttemptedAt).toBeUndefined();
  });

  it("[meter-photo] keeps environmental values and their photo when the reading is refused", async () => {
    const app = await boot((url) =>
      url.endsWith("/environmental") ? finishedJob() : json({ reading }),
    );
    const { MeterPhotoCapture } = await import("../MeterPhotoCapture");
    render(<MeterPhotoCapture inspectionId="done" mode="environmental" />);
    choosePhoto("meter.jpg");
    fireEvent.click(await screen.findByRole("button", { name: /Analyse meter photo with AI/i }));
    await screen.findByText(/Confirm Environmental Reading/i);
    const inputs = screen.getAllByRole("spinbutton");
    [22.4, 55, 12.1].forEach((value, i) =>
      fireEvent.change(inputs[i], { target: { value: String(value) } }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Apply to Inspection/i }));
    expect(await screen.findByText("This job is finished.")).toBeInTheDocument();
    expect(screen.getAllByRole("spinbutton")[0]).toHaveDisplayValue("22.4");
    expect(app.posts("/photos")).toHaveLength(0);
    expect(await savedReadings(app)).toHaveLength(0);
  });
});

/**
 * A shared device: the next person signs in while a slow save is still out. The
 * work must not show up for, or be sent by, them, and must still be there when
 * the person who captured it signs back in.
 */
describe("RA-7968 a different person signs in before the save ends", () => {
  /** Holds the first matching answer until the test lets it go. */
  function slow(part: string, answer: Response, rest: Reply) {
    let release: () => void = () => {};
    let held = false;
    const wait = new Promise<void>((done) => {
      release = done;
    });
    const reply: Reply = async (url, init) => {
      if (held || !url.endsWith(part) || init?.method !== "POST") return rest(url, init);
      held = true;
      await wait;
      return answer;
    };
    return { reply, release: () => release() };
  }
  async function switchWhileOut(app: App, part: string, release: () => void) {
    await waitFor(() => expect(app.posts(part)).toHaveLength(1));
    await app.signInAs(ownerB);
    release();
  }

  it.each(["camera-button", "upload-control"])(
    "[%s] files the photo under the person who took it",
    async (client) => {
      const server = slow("/photos", down(), () => json({ photos: [] }));
      const app = await boot(server.reply);
      const save = vi.spyOn(app.photos, "queueEvidenceUpload");
      if (client === "camera-button") {
        const { CapturePhotoFab } = await import("../CapturePhotoFab");
        render(<CapturePhotoFab inspectionId="done" inspectionStatus="SUBMITTED" />);
        choosePhoto();
        fireEvent.click(await screen.findByRole("button", { name: "Save photo" }));
      } else {
        const { InspectionPhotoUploadControl } = await import("../InspectionPhotoUploadControl");
        render(<InspectionPhotoUploadControl inspectionId="done" onVerified={vi.fn()} />);
        choosePhoto();
      }
      await switchWhileOut(app, "/photos", server.release);
      await waitFor(() => expect(save).toHaveBeenCalled());
      await save.mock.results[0].value;
      expect(await savedPhotos(app)).toHaveLength(0);
      await app.signInAs(ownerA);
      expect(await savedPhotos(app)).toHaveLength(1);
    },
  );

  it.each(["quick-moisture", "moisture-form", "meter-photo"])(
    "[%s] files the reading under the person who took it",
    async (client) => {
      const server = slow("/moisture", down(), () =>
        json({
          reading: {
            brand: "protimeter",
            readingValue: 18.5,
            readingUnit: "WME",
            displayText: "18.5% WME",
            confidence: "high",
          },
        }),
      );
      const app = await boot(server.reply);
      const save = vi.spyOn(app.readings, "queueWrite");
      const savePhoto = vi.spyOn(app.photos, "queueEvidenceUpload");
      if (client === "quick-moisture") {
        const { QuickMoistureEntry } = await import("@/components/mobile/QuickMoistureEntry");
        render(<QuickMoistureEntry inspectionId="done" />);
        for (const name of ["Floor - lounge", "3", "7", "Save Reading"]) {
          fireEvent.click(screen.getByRole("button", { name }));
        }
      } else if (client === "moisture-form") {
        const { MoistureReadingEntryForm } = await import("../MoistureReadingEntryForm");
        render(<MoistureReadingEntryForm inspectionId="done" onSuccess={vi.fn()} />);
        fireEvent.change(screen.getByLabelText(/^Location/i), { target: { value: "Lounge" } });
        fireEvent.change(screen.getByLabelText(/Moisture Reading/i), { target: { value: "37.4" } });
        fireEvent.click(screen.getByRole("button", { name: /Save Reading/i }));
      } else {
        const { MeterPhotoCapture } = await import("../MeterPhotoCapture");
        render(<MeterPhotoCapture inspectionId="done" mode="moisture" />);
        choosePhoto("meter.jpg");
        fireEvent.click(await screen.findByRole("button", { name: /Analyse meter photo with AI/i }));
        await screen.findByText(/Confirm Moisture Reading/i);
        fireEvent.change(screen.getByPlaceholderText(/Master bedroom — east wall/i), {
          target: { value: "Lounge" },
        });
        fireEvent.click(screen.getByRole("button", { name: /Save Reading/i }));
      }
      await switchWhileOut(app, "/moisture", server.release);
      await waitFor(() => expect(save).toHaveBeenCalled());
      await save.mock.results[0].value;
      if (client === "meter-photo") {
        await waitFor(() => expect(savePhoto).toHaveBeenCalled());
        await savePhoto.mock.results[0].value;
      }
      expect(await savedReadings(app)).toHaveLength(0);
      expect(await savedPhotos(app)).toHaveLength(0);
      await app.signInAs(ownerA);
      expect(await savedReadings(app)).toHaveLength(1);
      expect(await savedPhotos(app)).toHaveLength(client === "meter-photo" ? 1 : 0);
    },
  );

  it("[camera-button] does not send the last person's photo as the next person", async () => {
    const app = await boot(() => json({}, 201));
    const { CapturePhotoFab } = await import("../CapturePhotoFab");
    render(<CapturePhotoFab inspectionId="done" inspectionStatus="SUBMITTED" />);
    choosePhoto();
    const save = await screen.findByRole("button", { name: "Save photo" });
    await app.signInAs(ownerB);
    fireEvent.click(save);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Save photo" })).not.toBeInTheDocument(),
    );
    expect(app.posts("/photos")).toHaveLength(0);
    expect(await savedPhotos(app)).toHaveLength(0);
    await app.signInAs(ownerA);
    expect(await savedPhotos(app)).toHaveLength(1);
  });
});
