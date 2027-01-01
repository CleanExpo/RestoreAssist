import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { OPERATING_PROVIDERS } from "@/lib/workspace/provider-connections";
import { noOperatingKeyNote } from "@/lib/setup/checks";
import { BILLING_LAPSED_MESSAGE, friendlySaveError } from "@/components/setup/AiKeyCard";

const root = join(__dirname, "..", "..", "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

describe("admin setup findings (17/12/2026 audit)", () => {
  it("no-key message names every operating provider, including Gemini and Meta", () => {
    const note = noOperatingKeyNote();
    expect(OPERATING_PROVIDERS).toContain("GOOGLE");
    expect(note).toContain("Google Gemini");
    expect(note).toContain("Meta");
    for (const name of ["Anthropic", "OpenAI", "OpenRouter"]) expect(note).toContain(name);
  });

  it("a lapsed payment reads as billing, not as a permissions problem", () => {
    expect(friendlySaveError(403, "WORKSPACE_SUSPENDED")).toBe(BILLING_LAPSED_MESSAGE);
    expect(BILLING_LAPSED_MESSAGE).toMatch(/billing has lapsed/i);
    // A genuine permissions 403 keeps its own message.
    expect(friendlySaveError(403, "FORBIDDEN")).toMatch(/permission/i);
  });

  it("credentials page uses plain English, not internal rule numbers", () => {
    const page = read("app/dashboard/settings/credentials/page.tsx");
    expect(page).not.toMatch(/per rule \d+/i);
  });

  it("setup screens cite the reference standard as AS-IICRC S500:2025, with no compliance claim", () => {
    const shell = read("components/setup/SetupShell.tsx");
    const welcome = read("components/setup/WelcomeOverview.tsx");
    expect(shell).toContain("Reference standard: AS-IICRC S500:2025");
    expect(welcome).toContain("AS-IICRC S500:2025 as the reference standard");
    for (const src of [shell, welcome]) {
      expect(src).not.toMatch(/aligned to IICRC S500/);
      expect(src).not.toMatch(/S500:(?!2025)/);
    }
  });
});
