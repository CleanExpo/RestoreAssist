// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  render,
  screen,
  waitFor,
  fireEvent,
} from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

// RA-7051: VoiceAssistant reuses VoiceNoteButton, which imports the offline
// queue. Mock it (same idiom as voice-note-button.test.tsx) so the offline
// path is observable without IndexedDB.
const queueVoiceNote = vi.fn();
vi.mock("@/lib/voice-note-queue", () => ({
  queueVoiceNote: (...args: unknown[]) => queueVoiceNote(...args),
  getPendingTranscripts: async () => [],
  markTranscriptConsumed: async () => {},
  VOICE_NOTES_DRAINED_EVENT: "ra-voice-notes-drained",
}));

import { ROOM_WALK_UTTERANCE, VoiceAssistant } from "../VoiceAssistant";

// RA-7051: minimal MediaRecorder + getUserMedia stand-ins (same idiom as
// components/voice/__tests__/voice-note-button.test.tsx) so the Whisper
// push-to-talk path runs under jsdom.
class FakeMediaRecorder {
  static isTypeSupported() {
    return true;
  }
  state: "inactive" | "recording" = "inactive";
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(
    public stream: MediaStream,
    public options?: unknown,
  ) {}
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["chunk"], { type: "audio/webm" }) });
    this.onstop?.();
  }
}

function mockGetUserMedia(reject = false) {
  const stream = {
    getTracks: () => [{ stop: vi.fn() }],
  } as unknown as MediaStream;
  Object.defineProperty(window.navigator, "mediaDevices", {
    value: {
      getUserMedia: reject
        ? vi.fn().mockRejectedValue(new Error("Permission denied"))
        : vi.fn().mockResolvedValue(stream),
    },
    configurable: true,
  });
}

async function recordOnce() {
  fireEvent.click(screen.getByRole("button", { name: "Start voice note" }));
  await waitFor(() => screen.getByRole("button", { name: "Stop recording" }));
  fireEvent.click(screen.getByRole("button", { name: "Stop recording" }));
}

function streamResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  let i = 0;
  return {
    ok: true,
    status: 200,
    body: {
      getReader() {
        return {
          read: async () =>
            i < frames.length
              ? { done: false, value: encoder.encode(frames[i++]) }
              : { done: true, value: undefined },
        };
      },
    },
  } as unknown as Response;
}

/** Emits the given frames, then the reader rejects (simulates a network drop). */
function streamThenError(frames: string[]): Response {
  const encoder = new TextEncoder();
  let i = 0;
  return {
    ok: true,
    status: 200,
    body: {
      getReader() {
        return {
          read: async () => {
            if (i < frames.length) {
              return { done: false, value: encoder.encode(frames[i++]) };
            }
            throw new Error("network drop");
          },
        };
      },
    },
  } as unknown as Response;
}

const sessionOk = {
  ok: true,
  status: 201,
  json: async () => ({ data: { sessionId: "s1" } }),
} as unknown as Response;

function ask(text: string) {
  fireEvent.change(screen.getByLabelText("Ask the Live Teacher"), {
    target: { value: text },
  });
  fireEvent.click(screen.getByRole("button", { name: "Ask" }));
}

beforeEach(() => {
  vi.restoreAllMocks();
  // jsdom lacks scrollIntoView
  Element.prototype.scrollIntoView = vi.fn();
});

describe("VoiceAssistant", () => {
  it("disables Ask until there is input", () => {
    render(<VoiceAssistant inspectionId="insp1" />);
    expect(screen.getByRole("button", { name: "Ask" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Ask the Live Teacher"), {
      target: { value: "What category is this?" },
    });
    expect(screen.getByRole("button", { name: "Ask" })).toBeEnabled();
  });

  it("Walk the rooms asks Margot for the next room in one tap, keeping the typed draft", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/live-teacher/session") return Promise.resolve(sessionOk);
      return Promise.resolve(
        streamResponse([
          `data: ${JSON.stringify({ type: "token", content: "Bedroom 1: I still need the flooring type." })}\n\n`,
          `data: ${JSON.stringify({ type: "done", utteranceId: "u1", clauseRefs: [], confidence: 0.8 })}\n\n`,
        ]),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<VoiceAssistant inspectionId="insp1" />);
    fireEvent.change(screen.getByLabelText("Ask the Live Teacher"), {
      target: { value: "half-typed note" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Walk the rooms" }));

    await waitFor(() =>
      expect(
        screen.getByText("Bedroom 1: I still need the flooring type."),
      ).toBeInTheDocument(),
    );
    const turnCall = fetchMock.mock.calls.find(
      (c) => c[0] === "/api/live-teacher/turn",
    );
    const body = JSON.parse((turnCall![1] as RequestInit).body as string);
    expect(body).toEqual({ sessionId: "s1", utterance: ROOM_WALK_UTTERANCE });
    // The tech's own draft is not wiped by the one-tap walk.
    expect(screen.getByLabelText("Ask the Live Teacher")).toHaveValue("half-typed note");
  });

  it("opens a session, streams a grounded answer, and shows citations + confidence", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/live-teacher/session") return Promise.resolve(sessionOk);
      return Promise.resolve(
        streamResponse([
          `data: ${JSON.stringify({ type: "token", content: "This is Category 2 water." })}\n\n`,
          `data: ${JSON.stringify({ type: "done", utteranceId: "u1", clauseRefs: ["S500:2021 §10.5"], confidence: 0.83 })}\n\n`,
        ]),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<VoiceAssistant inspectionId="insp1" jurisdiction="AU" />);
    ask("What category is this?");

    await waitFor(() =>
      expect(screen.getByText("This is Category 2 water.")).toBeInTheDocument(),
    );
    expect(screen.getByText("S500:2021 §10.5")).toBeInTheDocument();
    expect(screen.getByText("Confidence 83%")).toBeInTheDocument();

    // session created, then a turn with the right body
    const sessionCall = fetchMock.mock.calls.find(
      (c) => c[0] === "/api/live-teacher/session",
    );
    expect(sessionCall).toBeTruthy();
    const turnCall = fetchMock.mock.calls.find(
      (c) => c[0] === "/api/live-teacher/turn",
    );
    const body = JSON.parse((turnCall![1] as RequestInit).body as string);
    expect(body).toEqual({ sessionId: "s1", utterance: "What category is this?" });
  });

  it("renders a success tool-call card when the teacher logs a reading (RA-1132i-2)", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/live-teacher/session") return Promise.resolve(sessionOk);
      return Promise.resolve(
        streamResponse([
          `data: ${JSON.stringify({ type: "tool_call", id: "tc1", toolName: "take_reading", ok: true, result: { location: "Bathroom", value: 45, unit: "PERCENT_MC" } })}\n\n`,
          `data: ${JSON.stringify({ type: "token", content: "Logged 45% in the bathroom." })}\n\n`,
          `data: ${JSON.stringify({ type: "done", utteranceId: "u1", clauseRefs: [], confidence: 0.9 })}\n\n`,
        ]),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<VoiceAssistant inspectionId="insp1" />);
    ask("Bathroom drywall reads 45 percent");

    await waitFor(() =>
      expect(
        screen.getByText("Logged reading — Bathroom: 45 PERCENT_MC"),
      ).toBeInTheDocument(),
    );
    expect(screen.getByText("Live Teacher action")).toBeInTheDocument();
    expect(
      screen.getByText("Logged 45% in the bathroom."),
    ).toBeInTheDocument();
  });

  it("renders a check_report_gaps card with the gap list (RA-1132f-2)", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/live-teacher/session") return Promise.resolve(sessionOk);
      return Promise.resolve(
        streamResponse([
          `data: ${JSON.stringify({ type: "tool_call", id: "g1", toolName: "check_report_gaps", ok: true, result: { gaps: [{ field: "photos", severity: "warn", description: "No photos captured for this inspection" }, { field: "iicrcClassification", severity: "block", description: "IICRC S500:2021 water category and class not yet determined" }] } })}\n\n`,
          `data: ${JSON.stringify({ type: "token", content: "You still need photos and a classification." })}\n\n`,
          `data: ${JSON.stringify({ type: "done", utteranceId: "u1", clauseRefs: [], confidence: 0.9 })}\n\n`,
        ]),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<VoiceAssistant inspectionId="insp1" />);
    ask("What am I still missing?");

    await waitFor(() =>
      expect(
        screen.getByText("Report check — 2 gaps to address"),
      ).toBeInTheDocument(),
    );
    expect(
      screen.getByText("No photos captured for this inspection"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "IICRC S500:2021 water category and class not yet determined",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Blocker")).toBeInTheDocument();
    expect(screen.getByText("Check")).toBeInTheDocument();
  });

  it("renders a muted 'not completed' card when a tool call fails", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/live-teacher/session") return Promise.resolve(sessionOk);
      return Promise.resolve(
        streamResponse([
          `data: ${JSON.stringify({ type: "tool_call", id: "tc1", toolName: "take_reading", ok: false, error: "tenancy check failed" })}\n\n`,
          `data: ${JSON.stringify({ type: "token", content: "I couldn't log that." })}\n\n`,
          `data: ${JSON.stringify({ type: "done", utteranceId: "u1", clauseRefs: [], confidence: 0.5 })}\n\n`,
        ]),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<VoiceAssistant inspectionId="insp1" />);
    ask("log a reading");

    await waitFor(() =>
      expect(screen.getByText("Action not completed")).toBeInTheDocument(),
    );
    expect(screen.getByText("Take reading")).toBeInTheDocument();
    // The failure must NOT masquerade as a successful log.
    expect(
      screen.queryByText(/^Logged reading/),
    ).not.toBeInTheDocument();
  });

  it("keeps the tool-call card when the stream drops after an action was logged (RA-1132i-2)", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/live-teacher/session") return Promise.resolve(sessionOk);
      return Promise.resolve(
        streamThenError([
          `data: ${JSON.stringify({ type: "tool_call", id: "tc1", toolName: "take_reading", ok: true, result: { location: "Bathroom", value: 45, unit: "PERCENT_MC" } })}\n\n`,
        ]),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<VoiceAssistant inspectionId="insp1" />);
    ask("Bathroom reads 45");

    // The reading was persisted server-side; its card must survive the drop so
    // the tech doesn't re-log it.
    await waitFor(() =>
      expect(
        screen.getByText("Logged reading — Bathroom: 45 PERCENT_MC"),
      ).toBeInTheDocument(),
    );
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("renders a WHS confirm card and records only on confirm (RA-1132f-3)", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/live-teacher/session") return Promise.resolve(sessionOk);
      if (url === "/api/live-teacher/hazard/confirm") {
        return Promise.resolve({
          ok: true,
          status: 201,
          json: async () => ({ data: { incidentId: "whs-1", hazard: { hazardType: "asbestos", severity: "HIGH", location: "Ceiling void" } } }),
        } as unknown as Response);
      }
      return Promise.resolve(
        streamResponse([
          `data: ${JSON.stringify({ type: "tool_proposal", id: "tc-1", toolName: "flag_whs_hazard", args: { hazardType: "asbestos", severity: "HIGH", location: "Ceiling void", controls: ["Isolate area"] } })}\n\n`,
          `data: ${JSON.stringify({ type: "token", content: "I've flagged an asbestos hazard for your confirmation." })}\n\n`,
          `data: ${JSON.stringify({ type: "done", utteranceId: "u1", clauseRefs: [], confidence: 0.6 })}\n\n`,
        ]),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<VoiceAssistant inspectionId="insp1" />);
    ask("There's asbestos in the ceiling");

    await waitFor(() =>
      expect(screen.getByText("Confirm WHS hazard")).toBeInTheDocument(),
    );
    expect(screen.getByText("asbestos — HIGH")).toBeInTheDocument();
    expect(screen.getByText("Location: Ceiling void")).toBeInTheDocument();
    // Nothing recorded before confirm.
    expect(
      fetchMock.mock.calls.some(
        (c) => c[0] === "/api/live-teacher/hazard/confirm",
      ),
    ).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Confirm & record" }));

    await waitFor(() =>
      expect(screen.getByText(/Recorded: asbestos hazard/)).toBeInTheDocument(),
    );
    const confirmCall = fetchMock.mock.calls.find(
      (c) => c[0] === "/api/live-teacher/hazard/confirm",
    );
    expect(
      JSON.parse((confirmCall![1] as RequestInit).body as string),
    ).toEqual({ toolCallId: "tc-1" });
    expect(screen.queryByText("Confirm WHS hazard")).not.toBeInTheDocument();
  });

  it.each([
    [200, { data: { incidentId: "whs-1", hazard: { hazardType: "electrical", severity: "LOW", location: "Hall" } } }, /Recorded: electrical hazard/],
    [409, { error: { message: "This hazard was removed from the job." } }, /This hazard was removed from the job/],
    [200, null, /Confirm it again to see what was recorded/],
    [200, { data: { incidentId: "whs-1" } }, /Confirm it again to see what was recorded/],
    ...[
      { incidentId: " " }, { hazardType: " " }, { severity: undefined }, { severity: "SEVERE" }, { location: undefined },
    ].map(({ incidentId = "whs-1", ...part }): [number, object, RegExp] => [
      200,
      { data: { incidentId, hazard: { hazardType: "electrical", severity: "LOW", location: null, ...part } } },
      /Confirm it again to see what was recorded/,
    ]),
    [503, { error: { message: "Internal detail" } }, /Could not record the hazard. Please try again/],
  ])("says what was saved, or why it was not (%s)", async (status, body, said) => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/live-teacher/session") return sessionOk;
      if (url === "/api/live-teacher/hazard/confirm") return Response.json(body, { status });
      return streamResponse([
        `data: ${JSON.stringify({ type: "tool_proposal", id: "tc-1", toolName: "flag_whs_hazard", args: { hazardType: "asbestos", severity: "HIGH" } })}\n\n`,
        `data: ${JSON.stringify({ type: "done", utteranceId: "u1", clauseRefs: [], confidence: 0.6 })}\n\n`,
      ]);
    }));
    render(<VoiceAssistant inspectionId="insp1" />);
    ask("There's asbestos in the ceiling");
    fireEvent.click(await screen.findByRole("button", { name: "Confirm & record" }));
    expect(await screen.findByText(said)).toBeInTheDocument();
    // What was proposed is not what was recorded, so it is never read out as that.
    expect(screen.queryByText(/Recorded: asbestos/)).not.toBeInTheDocument();
    expect(screen.queryAllByText("Confirm WHS hazard")).toHaveLength(said.source.startsWith("Recorded") ? 0 : 1);
  });

  it("keeps each hazard until its own answer comes, when two are sent", async () => {
    const replies: ((r: Response) => void)[] = [];
    const propose = (id: string, hazardType: string) =>
      `data: ${JSON.stringify({ type: "tool_proposal", id, toolName: "flag_whs_hazard", args: { hazardType, severity: "HIGH" } })}\n\n`;
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/live-teacher/session") return Promise.resolve(sessionOk);
      if (url === "/api/live-teacher/hazard/confirm") {
        return new Promise<Response>((resolve) => { replies.push(resolve); });
      }
      return Promise.resolve(streamResponse([
        propose("tc-1", "asbestos"),
        propose("tc-2", "electrical"),
        `data: ${JSON.stringify({ type: "done", utteranceId: "u1", clauseRefs: [], confidence: 0.6 })}\n\n`,
      ]));
    }));
    render(<VoiceAssistant inspectionId="insp1" />);
    ask("two things");
    await waitFor(() => expect(screen.getAllByText("Confirm WHS hazard")).toHaveLength(2));
    const buttons = (name: RegExp) => screen.getAllByRole("button", { name });
    fireEvent.click(buttons(/Confirm & record/)[0]);
    fireEvent.click(buttons(/Confirm & record/)[0]);
    await waitFor(() => expect(replies).toHaveLength(2));
    for (const dismiss of buttons(/Dismiss/)) expect(dismiss).toBeDisabled();
    replies[1](Response.json({ error: {} }, { status: 503 }));
    await waitFor(() => expect(buttons(/Dismiss/)[1]).toBeEnabled());
    expect(buttons(/Dismiss/)[0]).toBeDisabled();
    // Each says what became of it, and neither takes the other's place.
    replies[0](Response.json({ error: { message: "This hazard was removed from the job." } }, { status: 409 }));
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2));
    expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual([
      "This hazard was removed from the job.",
      "Could not record the hazard. Please try again.",
    ]);
  });

  it("dismisses a WHS proposal without recording anything", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/live-teacher/session") return Promise.resolve(sessionOk);
      return Promise.resolve(
        streamResponse([
          `data: ${JSON.stringify({ type: "tool_proposal", id: "tc-1", toolName: "flag_whs_hazard", args: { hazardType: "electrical", severity: "MEDIUM" } })}\n\n`,
          `data: ${JSON.stringify({ type: "token", content: "Flagged for your review." })}\n\n`,
          `data: ${JSON.stringify({ type: "done", utteranceId: "u1", clauseRefs: [], confidence: 0.6 })}\n\n`,
        ]),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<VoiceAssistant inspectionId="insp1" />);
    ask("dodgy wiring");

    await waitFor(() =>
      expect(screen.getByText("Confirm WHS hazard")).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));

    await waitFor(() =>
      expect(screen.queryByText("Confirm WHS hazard")).not.toBeInTheDocument(),
    );
    expect(
      fetchMock.mock.calls.some(
        (c) => c[0] === "/api/live-teacher/hazard/confirm",
      ),
    ).toBe(false);
  });

  it("lets the tech override an answer with an insurer-visible reason (RA-1132i-3)", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/live-teacher/session") return Promise.resolve(sessionOk);
      if (url === "/api/live-teacher/utterance/override") {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ data: { overridden: true } }),
        } as unknown as Response);
      }
      return Promise.resolve(
        streamResponse([
          `data: ${JSON.stringify({ type: "token", content: "This is Category 2 water." })}\n\n`,
          `data: ${JSON.stringify({ type: "done", utteranceId: "utt-9", clauseRefs: [], confidence: 0.8 })}\n\n`,
        ]),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<VoiceAssistant inspectionId="insp1" />);
    ask("What category?");

    await waitFor(() =>
      expect(screen.getByText("This is Category 2 water.")).toBeInTheDocument(),
    );
    // Override control appears once the utterance id arrives on `done`.
    fireEvent.click(screen.getByRole("button", { name: "Override" }));
    fireEvent.change(screen.getByLabelText("Override reason"), {
      target: { value: "It's Cat 3 — sewage present" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Record override" }));

    await waitFor(() =>
      expect(
        screen.getByText(/Overridden by technician: It's Cat 3 — sewage present/),
      ).toBeInTheDocument(),
    );
    const overrideCall = fetchMock.mock.calls.find(
      (c) => c[0] === "/api/live-teacher/utterance/override",
    );
    expect(
      JSON.parse((overrideCall![1] as RequestInit).body as string),
    ).toEqual({ utteranceId: "utt-9", reason: "It's Cat 3 — sewage present" });
  });

  it("shows the subscription CTA on 402 upgradeRequired", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/live-teacher/session") return Promise.resolve(sessionOk);
      return Promise.resolve({
        ok: false,
        status: 402,
        json: async () => ({ error: "x", upgradeRequired: true }),
      } as unknown as Response);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<VoiceAssistant inspectionId="insp1" />);
    ask("hello");

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "View plans" })).toBeInTheDocument(),
    );
    expect(
      screen.queryByRole("button", { name: "Add an AI key" }),
    ).not.toBeInTheDocument();
  });

  it("shows the BYOK CTA on 402 without upgradeRequired", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/live-teacher/session") return Promise.resolve(sessionOk);
      return Promise.resolve({
        ok: false,
        status: 402,
        json: async () => ({ error: { code: "PAYMENT_REQUIRED" } }),
      } as unknown as Response);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<VoiceAssistant inspectionId="insp1" />);
    ask("hello");

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Add an AI key" }),
      ).toBeInTheDocument(),
    );
  });

  it("renders a fallback when the stream errors mid-answer", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/live-teacher/session") return Promise.resolve(sessionOk);
      return Promise.resolve(
        streamResponse([
          `data: ${JSON.stringify({ type: "error", message: "Stream error" })}\n\n`,
        ]),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<VoiceAssistant inspectionId="insp1" />);
    ask("hello");

    await waitFor(() =>
      expect(
        screen.getByText(/something went wrong mid-answer/i),
      ).toBeInTheDocument(),
    );
  });
});

describe("VoiceAssistant — voice-lite push-to-talk (RA-7051)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    Element.prototype.scrollIntoView = vi.fn();
    queueVoiceNote.mockReset();
    mockGetUserMedia();
    (global as unknown as { MediaRecorder: unknown }).MediaRecorder =
      FakeMediaRecorder;
    Object.defineProperty(window.navigator, "onLine", {
      value: true,
      configurable: true,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads replies aloud by default when speech synthesis is available", () => {
    vi.stubGlobal("speechSynthesis", { cancel: vi.fn(), speak: vi.fn() });
    render(<VoiceAssistant inspectionId="insp1" />);
    const control = screen.getByRole("checkbox", { name: /read replies aloud/i });
    expect(control).toBeChecked();
  });

  it("drops the Whisper transcript into the input and does not auto-send", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/ai/voice-note-transcribe") {
        return Promise.resolve({
          status: 200,
          ok: true,
          json: async () => ({ transcript: "Is this Category 3 water?" }),
        } as unknown as Response);
      }
      if (url === "/api/live-teacher/session") return Promise.resolve(sessionOk);
      return Promise.resolve(
        streamResponse([
          `data: ${JSON.stringify({ type: "token", content: "Yes." })}\n\n`,
          `data: ${JSON.stringify({ type: "done", utteranceId: "u1", clauseRefs: [], confidence: 0.9 })}\n\n`,
        ]),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<VoiceAssistant inspectionId="insp1" />);
    await recordOnce();

    const textarea = await screen.findByLabelText<HTMLTextAreaElement>(
      "Ask the Live Teacher",
    );
    await waitFor(() =>
      expect(textarea.value).toBe("Is this Category 3 water?"),
    );
    // The transcript must NOT auto-post a turn — the tech reviews then taps Ask.
    expect(
      fetchMock.mock.calls.some((c) => c[0] === "/api/live-teacher/turn"),
    ).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some((c) => c[0] === "/api/live-teacher/turn"),
      ).toBe(true),
    );
  });

  it("ignores an empty transcript (no turn, no throw)", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/ai/voice-note-transcribe") {
        return Promise.resolve({
          status: 200,
          ok: true,
          json: async () => ({ transcript: "   " }),
        } as unknown as Response);
      }
      return Promise.resolve(sessionOk);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<VoiceAssistant inspectionId="insp1" />);
    await recordOnce();

    const textarea = screen.getByLabelText<HTMLTextAreaElement>(
      "Ask the Live Teacher",
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Start voice note" })).toBeEnabled(),
    );
    expect(textarea.value).toBe("");
    expect(
      fetchMock.mock.calls.some((c) => c[0] === "/api/live-teacher/turn"),
    ).toBe(false);
  });

  it("falls back to the Web Speech mic when transcribe returns 402", async () => {
    // Web Speech must be supported for the fallback tier to render.
    class FakeRecognition {
      lang = "";
      interimResults = false;
      continuous = false;
      onresult: unknown = null;
      onend: unknown = null;
      onerror: unknown = null;
      start = vi.fn();
      stop = vi.fn();
    }
    (window as unknown as { SpeechRecognition: unknown }).SpeechRecognition =
      FakeRecognition;

    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/ai/voice-note-transcribe") {
        return Promise.resolve({
          status: 402,
          ok: false,
          json: async () => ({ error: { code: "PAYMENT_REQUIRED" } }),
        } as unknown as Response);
      }
      return Promise.resolve(sessionOk);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<VoiceAssistant inspectionId="insp1" />);
    await recordOnce();

    // The Web Speech "Speak" button appears; the panel does not dead-end.
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Start voice input" }),
      ).toBeInTheDocument(),
    );
    expect(
      screen.queryByRole("button", { name: "Start voice note" }),
    ).not.toBeInTheDocument();

    delete (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition;
  });

  it("shows a type-instead message when neither Whisper nor Web Speech is available", async () => {
    // No SpeechRecognition on window (iPad Safari / Firefox) → micSupported
    // false. Combined with a no-key 402 from transcribe, the mic area must not
    // dead-end.
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/ai/voice-note-transcribe") {
        return Promise.resolve({
          status: 402,
          ok: false,
          json: async () => ({ error: { code: "PAYMENT_REQUIRED" } }),
        } as unknown as Response);
      }
      return Promise.resolve(sessionOk);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<VoiceAssistant inspectionId="insp1" />);
    await recordOnce();

    await waitFor(() =>
      expect(
        screen.getByText(/Voice unavailable on this device/i),
      ).toBeInTheDocument(),
    );
    // Neither mic tier renders, but the textarea stays usable.
    expect(
      screen.queryByRole("button", { name: "Start voice note" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Start voice input" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByLabelText<HTMLTextAreaElement>("Ask the Live Teacher"),
    ).toBeEnabled();
  });

  it("queues offline instead of posting a turn", async () => {
    Object.defineProperty(window.navigator, "onLine", {
      value: false,
      configurable: true,
    });
    queueVoiceNote.mockResolvedValue("vn-1");
    const fetchMock = vi.fn(() => Promise.resolve(sessionOk));
    vi.stubGlobal("fetch", fetchMock);

    render(<VoiceAssistant inspectionId="insp1" />);
    await recordOnce();

    await waitFor(() => expect(queueVoiceNote).toHaveBeenCalledTimes(1));
    const textarea = screen.getByLabelText<HTMLTextAreaElement>(
      "Ask the Live Teacher",
    );
    expect(textarea.value).toBe("");
    expect(
      fetchMock.mock.calls.some((c) => c[0] === "/api/live-teacher/turn"),
    ).toBe(false);
  });

  it("stays idle when microphone permission is denied", async () => {
    mockGetUserMedia(true);
    const fetchMock = vi.fn(() => Promise.resolve(sessionOk));
    vi.stubGlobal("fetch", fetchMock);

    render(<VoiceAssistant inspectionId="insp1" />);
    fireEvent.click(screen.getByRole("button", { name: "Start voice note" }));

    // No crash; the Whisper button remains ready and no turn is posted.
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Start voice note" }),
      ).toBeInTheDocument(),
    );
    expect(
      fetchMock.mock.calls.some((c) => c[0] === "/api/live-teacher/turn"),
    ).toBe(false);
  });
});

describe("VoiceAssistant — pilot UX fixes (F7/F8/F10)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    Element.prototype.scrollIntoView = vi.fn();
    Object.defineProperty(window.navigator, "onLine", {
      value: true,
      configurable: true,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("F7: surfaces an explicit offline state and preserves the typed question when the request drops in a dead-zone", async () => {
    Object.defineProperty(window.navigator, "onLine", {
      value: false,
      configurable: true,
    });
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/live-teacher/session") return Promise.resolve(sessionOk);
      // Dead-zone: the /turn request never leaves the device.
      return Promise.reject(new TypeError("Failed to fetch"));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<VoiceAssistant inspectionId="insp1" />);
    ask("What category is this?");

    await waitFor(() =>
      expect(
        screen.getByText(/you're offline — your question wasn't sent/i),
      ).toBeInTheDocument(),
    );
    // The typed question is preserved in the input so it isn't lost.
    const textarea = screen.getByLabelText<HTMLTextAreaElement>(
      "Ask the Live Teacher",
    );
    expect(textarea.value).toBe("What category is this?");
    // The un-sent question lives ONLY in the input — no lingering transcript
    // bubble or pending placeholder (getAllByText would find 2 if a bubble
    // remained alongside the restored textarea value).
    expect(screen.getAllByText("What category is this?")).toHaveLength(1);
    // Ask is usable again for the retry.
    expect(screen.getByRole("button", { name: "Ask" })).toBeEnabled();
  });

  it("F8: shows a session-expired sign-in CTA on 401 and keeps the question", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/live-teacher/session") return Promise.resolve(sessionOk);
      return Promise.resolve({
        ok: false,
        status: 401,
        json: async () => ({ error: "unauthorized" }),
      } as unknown as Response);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<VoiceAssistant inspectionId="insp1" />);
    ask("What category?");

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Sign in" }),
      ).toBeInTheDocument(),
    );
    expect(screen.getByText(/session expired/i)).toBeInTheDocument();
    // Not a generic "could not answer" error, and the question survives for
    // after sign-in.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const textarea = screen.getByLabelText<HTMLTextAreaElement>(
      "Ask the Live Teacher",
    );
    expect(textarea.value).toBe("What category?");
  });

  it.each([
    ["iPhone", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari", "ios"],
    ["Android", "Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/120", "android"],
    ["desktop", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/120", "web"],
  ])(
    "F10: derives deviceOs from a %s user agent",
    async (_label, userAgent, expected) => {
      Object.defineProperty(window.navigator, "userAgent", {
        value: userAgent,
        configurable: true,
      });
      const fetchMock = vi.fn((url: string) => {
        if (url === "/api/live-teacher/session")
          return Promise.resolve(sessionOk);
        return Promise.resolve(
          streamResponse([
            `data: ${JSON.stringify({ type: "done", utteranceId: "u1", clauseRefs: [], confidence: 0.9 })}\n\n`,
          ]),
        );
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<VoiceAssistant inspectionId="insp1" />);
      ask("hi");

      await waitFor(() =>
        expect(
          fetchMock.mock.calls.some(
            (c) => c[0] === "/api/live-teacher/session",
          ),
        ).toBe(true),
      );
      const sessionCall = fetchMock.mock.calls.find(
        (c) => c[0] === "/api/live-teacher/session",
      );
      const body = JSON.parse((sessionCall![1] as RequestInit).body as string);
      expect(body.deviceOs).toBe(expected);
    },
  );
});
