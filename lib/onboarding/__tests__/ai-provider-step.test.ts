import { describe, expect, it } from "vitest";
import {
  AI_PROVIDER_ROUTE,
  aiProviderSettingsHref,
  buildAiProviderOnboardingStep,
  labelForAiProvider,
  parseAiProviderQueryParam,
} from "../ai-provider-step";

describe("buildAiProviderOnboardingStep (RA-6801)", () => {
  it.each(["DISABLED", "FAILED"] as const)("funded trial with %s Anthropic explains the connection state without advertising readiness", (status) => {
    const step = buildAiProviderOnboardingStep({
      hasByokKey: false,
      fundedTrial: true,
      anthropicStatus: status,
    });
    expect(step.completed).toBe(false);
    expect(step.required).toBe(false);
    expect(step.route).toContain("provider=ANTHROPIC");
    expect(step.description).toMatch(status === "DISABLED" ? /disabled/i : /failed/i);
    expect(step.description).not.toMatch(/platform|trial credit|eligibility/i);
  });

  it("RA-8908: a funded trial with no key may finish setup but is asked for its own key", () => {
    const step = buildAiProviderOnboardingStep({
      hasByokKey: false,
      fundedTrial: true,
    });
    expect(step.completed).toBe(false);
    expect(step.required).toBe(false);
    expect(step.title).toMatch(/add your own AI key/i);
    expect(step.description).toMatch(/AI reports need your own AI key/i);
    expect(step.description).toMatch(/Anthropic/);
    expect(step.description).toContain("Settings → AI Providers");
    expect(step.description).toMatch(/Basic reports use no AI and need no key/);
    expect(step.description).not.toMatch(/platform|trial credit/i);
    expect(step.route).toBe(AI_PROVIDER_ROUTE);
  });

  it("still hard-requires BYOK when there is no funded trial", () => {
    const step = buildAiProviderOnboardingStep({ hasByokKey: false });
    expect(step.required).toBe(true);
    expect(step.completed).toBe(false);
    expect(step.title).toMatch(/add your anthropic or openai/i);
    expect(step.description).toMatch(/your own Anthropic or OpenAI key/i);
    expect(step.description).not.toMatch(/required to operate/i);
  });

  it("marks a personal key as complete and not required", () => {
    const step = buildAiProviderOnboardingStep({
      hasByokKey: true,
    });
    expect(step.required).toBe(false);
    expect(step.completed).toBe(true);
    expect(step.title).toMatch(/configured/i);
    expect(step.description).toMatch(/validity has not been checked/i);
    expect(step.description).not.toMatch(/generation is active/i);
  });

  it("says the stored key was rejected, with the date, instead of asking to add a key (RA-7428)", () => {
    const step = buildAiProviderOnboardingStep({
      hasByokKey: false,
      rejectedKey: {
        provider: "ANTHROPIC",
        rejectedAt: new Date("2026-08-25T00:00:00Z"),
      },
    });
    expect(step.required).toBe(true);
    expect(step.completed).toBe(false);
    expect(step.title).toMatch(/Your Anthropic key was rejected on/);
    expect(step.title).toMatch(/25/);
    expect(step.title).toMatch(/Aug/);
    expect(step.title).not.toMatch(/add/i);
    expect(step.description).toMatch(/failed validation/i);
    expect(step.description).not.toMatch(/add your/i);
    expect(step.description).toMatch(/Basic reports do not need a key/);
    expect(step.description).not.toMatch(/to generate reports/i);
    expect(step.route).toBe(
      "/dashboard/settings/ai-providers?provider=ANTHROPIC",
    );
    expect(step.rejectedKey).toEqual({
      provider: "ANTHROPIC",
      rejectedAt: "2026-08-25T00:00:00.000Z",
    });
  });

  it("does not treat a rejected key as missing when an active key exists", () => {
    const step = buildAiProviderOnboardingStep({
      hasByokKey: true,
      rejectedKey: {
        provider: "ANTHROPIC",
        rejectedAt: new Date("2026-08-25T00:00:00Z"),
      },
    });
    expect(step.completed).toBe(true);
    expect(step.rejectedKey).toBeUndefined();
    expect(step.title).toMatch(/configured/i);
  });

  it("RA-8908: a funded trial is told its stored key was rejected, without a setup block", () => {
    const step = buildAiProviderOnboardingStep({
      hasByokKey: false,
      fundedTrial: true,
      rejectedKey: {
        provider: "OPENROUTER",
        rejectedAt: new Date("2026-08-25T00:00:00Z"),
      },
    });
    expect(step.required).toBe(false);
    expect(step.completed).toBe(false);
    expect(step.title).toMatch(/Your OpenRouter key was rejected on/);
    expect(step.route).toBe(
      "/dashboard/settings/ai-providers?provider=OPENROUTER",
    );
  });
});

describe("ai-provider settings deep-link (RA-7428)", () => {
  it("parses a provider query and ignores unknown values", () => {
    expect(parseAiProviderQueryParam("ANTHROPIC")).toBe("ANTHROPIC");
    expect(parseAiProviderQueryParam("anthropic")).toBe("ANTHROPIC");
    expect(parseAiProviderQueryParam("META")).toBe("META");
    expect(parseAiProviderQueryParam("meta")).toBe("META");
    expect(labelForAiProvider("META")).toBe("Meta");
    expect(parseAiProviderQueryParam("not-a-provider")).toBeNull();
    expect(parseAiProviderQueryParam(null)).toBeNull();
    expect(aiProviderSettingsHref("ANTHROPIC")).toBe(
      "/dashboard/settings/ai-providers?provider=ANTHROPIC",
    );
  });
});
