// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CancelSubscriptionDialog } from "../CancelSubscriptionDialog";

afterEach(() => vi.unstubAllGlobals());

it("says which plan the page was showing, so that another is never cancelled for it", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const ask = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ success: true }));
  vi.stubGlobal("fetch", ask);
  const onCancelled = vi.fn();
  render(<CancelSubscriptionDialog open subscriptionId="sub_1" onOpenChange={() => {}} onCancelled={onCancelled} />);
  fireEvent.click(screen.getAllByRole("radio")[0]);
  await act(async () => void fireEvent.click(screen.getByRole("button", { name: /cancel subscription|confirm|cancel my/i })));
  expect(onCancelled).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(ask.mock.calls[0][1]?.body))).toMatchObject({ subscriptionId: "sub_1" });
});
