// @vitest-environment jsdom
// RA-9098: a jsdom test must be able to wait longer than Testing Library's 1000 ms
// default for something that appears late, as it does on a loaded CI runner.
// Without config/vitest.dom-async-timeout.ts this fails with "Unable to find an
// element with the text: slow".
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, screen } from "@testing-library/react";

afterEach(() => cleanup());

describe("Testing Library async wait (RA-9098)", () => {
  it("findBy waits for an element that appears after 2.5 seconds", async () => {
    setTimeout(() => {
      const el = document.createElement("p");
      el.textContent = "slow";
      document.body.appendChild(el);
    }, 2500);
    expect(await screen.findByText("slow")).toBeTruthy();
  });

  it("an element that never appears still fails, rather than waiting forever", async () => {
    const started = Date.now();
    await expect(screen.findByText("never", {}, { timeout: 300 })).rejects.toThrow(/never/);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
