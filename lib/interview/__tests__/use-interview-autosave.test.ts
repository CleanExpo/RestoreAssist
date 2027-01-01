// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useInterviewAutosave } from "../use-interview-autosave";

// What became of one copy says nothing about the next one.

const send = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", send);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  send.mockReset();
  window.localStorage.clear();
});
const answers = (answer: string) => [{ questionId: "q", questionText: "Q", answer }];
const urls = () => send.mock.calls.map(([url]) => url);

it("does not show an earlier interview's late failure on the next one, or try it again", async () => {
  let fail = (_: Error) => {};
  send.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
  const { result } = renderHook(() => useInterviewAutosave());
  act(() => result.current.enqueue("one", answers("a")));
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  act(() => result.current.enqueue("two", answers("b")));
  await act(async () => fail(new TypeError("offline")));
  expect(result.current).toMatchObject({ status: "saving", sessionId: "two" });
  send.mockImplementation(async () => Response.json({ success: true }));
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(result.current.status).toBe("saved");
  expect(urls()).toEqual(["/api/interviews/one", "/api/interviews/two"]);
});

it("stops saying that it is retrying once it is not", async () => {
  send.mockRejectedValue(new TypeError("offline"));
  const { result } = renderHook(() => useInterviewAutosave());
  act(() => result.current.enqueue("one", answers("a")));
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(result.current.status).toBe("error");
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  expect(result.current.status).toBe("failed");
  expect(send).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});

it("sends nothing after the page is left, though its request fails then", async () => {
  let fail = (_: Error) => {};
  send.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
  const { result, unmount } = renderHook(() => useInterviewAutosave());
  act(() => result.current.enqueue("one", answers("a")));
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  unmount();
  fail(new TypeError("offline"));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(send).toHaveBeenCalledTimes(1);
});

it("sends a newer copy once when the one before it was waiting to be tried again", async () => {
  send.mockRejectedValueOnce(new TypeError("offline"));
  send.mockImplementation(async () => Response.json({ success: true }));
  const { result, unmount } = renderHook(() => useInterviewAutosave());
  act(() => result.current.enqueue("one", answers("a")));
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(result.current.status).toBe("error");
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  act(() => result.current.enqueue("one", answers("b")));
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(send).toHaveBeenCalledTimes(2);
  expect(result.current.status).toBe("saved");
  send.mockRejectedValueOnce(new TypeError("offline"));
  act(() => result.current.enqueue("one", answers("c")));
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  unmount();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(send).toHaveBeenCalledTimes(3);
});
