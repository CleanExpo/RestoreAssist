// @vitest-environment jsdom
/**
 * D-09 (audit 2026-12-21) — RestoreAssist's own sales assistant (Margot) must
 * not appear on a token-gated page a restorer sends to THEIR client: a public
 * invoice, a portal, a signing page, a capture link or an invite. On a real
 * invoice the restorer's customer was being shown RestoreAssist marketing.
 *
 * The list of token routes is read from the app/ folder, so a new
 * app/<route>/[token] page is covered without editing this test.
 */
import { readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";

const nav = vi.hoisted(() => ({ path: "/" }));

vi.mock("next/navigation", () => ({ usePathname: () => nav.path }));
vi.mock("@/lib/capacitor", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/capacitor")>()),
  isCapacitorIOS: () => false,
}));
vi.mock("next/image", () => ({
  default: (props: Record<string, unknown>) => <img {...(props as object)} />,
}));

import { PublicAssistantOrb } from "../PublicAssistantOrb";

const appDir = join(__dirname, "..", "..", "..", "app");

function tokenRoutes(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "api" || entry === "node_modules" || entry === "__tests__")
      continue;
    const full = join(dir, entry);
    if (!statSync(full).isDirectory()) continue;
    if (entry === "[token]") {
      acc.push(
        "/" +
          relative(appDir, full)
            .split(sep)
            .map((seg) => (seg === "[token]" ? "tok_fictional_123" : seg))
            .join("/"),
      );
    }
    tokenRoutes(full, acc);
  }
  return acc;
}

const routes = tokenRoutes(appDir);

describe("Margot stays off token-gated customer pages", () => {
  afterEach(() => cleanup());

  it("finds the token routes (positive control)", () => {
    expect(routes).toEqual(
      expect.arrayContaining([
        "/invoices/public/tok_fictional_123",
        "/portal/tok_fictional_123",
        "/sign/tok_fictional_123",
        "/capture/tok_fictional_123",
        "/invite/tok_fictional_123",
      ]),
    );
  });

  it.each(routes)("renders nothing on %s", (path) => {
    nav.path = path;
    const { container } = render(<PublicAssistantOrb />);
    expect(container).toBeEmptyDOMElement();
  });

  it("still renders on a marketing page (negative control)", () => {
    nav.path = "/pricing";
    const { container } = render(<PublicAssistantOrb />);
    expect(container).not.toBeEmptyDOMElement();
  });
});
