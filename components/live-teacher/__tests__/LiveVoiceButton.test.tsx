/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LiveVoiceOptions, LiveVoiceStart } from "@/lib/live-teacher/live-voice-client";

const startLiveVoice = vi.hoisted(() => vi.fn());
vi.mock("@/lib/live-teacher/live-voice-client", () => ({ startLiveVoice, browserLiveVoiceDeps: () => ({}) }));
import { LiveVoiceButton } from "../LiveVoiceButton";

let calls: { options: LiveVoiceOptions; answer: (result: LiveVoiceStart) => void }[] = [];
const setMuted = vi.fn();
const session = { ok: true as const, session: { interactionId: "int_1", setMuted, end: vi.fn() } };
const button = (name: RegExp) => screen.getByRole("button", { name });
const goLive = () =>
  act(async () => {
    calls.at(-1)!.options.onStatus?.("live");
    calls.at(-1)!.answer(session);
  });

beforeEach(() => {
  calls = [];
  startLiveVoice.mockReset();
  startLiveVoice.mockImplementation(
    (options: LiveVoiceOptions) => new Promise((answer) => calls.push({ options, answer })),
  );
});
afterEach(cleanup);

it("stops a call that is still connecting when the page is left", () => {
  const { unmount } = render(<LiveVoiceButton inspectionId="insp-1" />);
  fireEvent.click(button(/Talk to Margot/));
  expect(calls[0].options.signal?.aborted).toBe(false);
  unmount();
  expect(calls[0].options.signal?.aborted).toBe(true);
});

it("can be stopped while it is connecting, without an error, and started again", async () => {
  render(<LiveVoiceButton inspectionId="insp-1" />);
  fireEvent.click(button(/Talk to Margot/));
  fireEvent.click(button(/Stop/));
  expect(calls[0].options.signal?.aborted).toBe(true);
  await act(async () => calls[0].answer({ ok: false, fallback: "connect_failed" }));
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(button(/Talk to Margot/));
  // The stopped call can't change what the new one shows.
  act(() => calls[0].options.onStatus?.("ended"));
  expect(button(/Connecting/)).toBeTruthy();
});

it("says so when a call fails by itself", async () => {
  render(<LiveVoiceButton inspectionId="insp-1" />);
  fireEvent.click(button(/Talk to Margot/));
  await act(async () => {
    calls[0].options.onStatus?.("ended");
    calls[0].answer({ ok: false, fallback: "connect_failed" });
  });
  expect(screen.getByRole("alert").textContent).toContain("Could not connect");
});

it("never shows a new call as muted because the last one was", async () => {
  render(<LiveVoiceButton inspectionId="insp-1" />);
  fireEvent.click(button(/Talk to Margot/));
  await goLive();
  fireEvent.click(button(/^Mute/));
  expect(setMuted).toHaveBeenCalledWith(true);
  act(() => calls[0].options.onStatus?.("ended"));
  fireEvent.click(button(/Talk to Margot/));
  await goLive();
  expect(button(/^Mute/).getAttribute("aria-pressed")).toBe("false");
});
