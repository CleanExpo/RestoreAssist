import { describe, expect, it } from "vitest";
import { BYOK_ALLOWED_MODELS } from "../byok-client";
import { BYOK_ALLOWED_MODELS as MOBILE_ALLOWED } from "../../../mobile/constants/byok";
import { modelRejectsSamplingParams } from "../../anthropic-models";

describe("BYOK allowlist", () => {
  it.each([
    "claude-fable-5-2",
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
  ])("includes %s", (m) => {
    expect(BYOK_ALLOWED_MODELS as readonly string[]).toContain(m);
    expect(MOBILE_ALLOWED as readonly string[]).toContain(m);
  });

  it("keeps previously saved models", () => {
    for (const m of [
      "claude-opus-4-6",
      "claude-sonnet-4-6",
      "claude-sonnet-5",
      "claude-opus-4-8",
      "gpt-5.4",
      "gpt-5.4-mini",
    ]) {
      expect(BYOK_ALLOWED_MODELS as readonly string[]).toContain(m);
    }
  });

  it("server allowlist is a superset of the mobile Claude entries", () => {
    for (const m of MOBILE_ALLOWED.filter((x) => x.startsWith("claude-"))) {
      expect(BYOK_ALLOWED_MODELS as readonly string[]).toContain(m);
    }
  });

  it("strips sampling params for 5.x models but not Sonnet 4.6", () => {
    for (const m of [
      "claude-fable-5-2",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
    ]) {
      expect(modelRejectsSamplingParams(m)).toBe(true);
    }
    expect(modelRejectsSamplingParams("claude-sonnet-4-6")).toBe(false);
    expect(modelRejectsSamplingParams("claude-haiku-4-5-20251001")).toBe(false);
  });
});
