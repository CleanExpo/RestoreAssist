import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// UNI model audit 19/12/2026. A model ID that the vendor has shut down, or that
// never existed, fails every request that names it. These files pick the model a
// BYOK or platform request is sent to, so none of them may name such an ID.
// Sources, read 19/12/2026:
//   Gemini API: https://ai.google.dev/gemini-api/docs/models
//     ("Gemini 3.1 Pro" is served only as gemini-3.1-pro-preview; there is no
//      gemini-3.1-flash; gemini-2.5-flash is deprecated; gemini-4-argon is
//      deprecated from 15/12/2026)
//   Vertex: https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/model-versions
//     (gemini-1.x and gemini-2.0-* retired)
//   Anthropic: https://platform.claude.com/docs/en/about-claude/models/overview
//     (Claude Opus 4 / 4.1, Sonnet 4 / 4.5 and all Claude 3 models retired)
const RETIRED: RegExp[] = [
  /\bgemini-pro(?:-vision)?(?![\w.-])/,
  /\bgemini-1\.[05][\w.-]*/,
  /\bgemini-2\.0-[\w-]+/,
  /\bgemini-2\.5-(?:flash|pro)(?![\w.-])/,
  /\bgemini-3-pro-preview\b/,
  /\bgemini-3\.1-(?:pro|flash)(?![\w.-])/,
  /\bgemini-4-argon\b/,
  /\bclaude-3[-.][\w.-]+/,
  /\bclaude-(?:opus-4|opus-4-1|sonnet-4|sonnet-4-5)(?:-20\d{6})?(?![\w.-])/,
];

const MODEL_FILES = [
  "app/api/ai/vision/route.ts",
  "lib/ai-provider.ts",
  "lib/ai/byok-client.ts",
  "lib/ai/byok-vision-client.ts",
  "lib/ai/contents-manifest.ts",
  "lib/ai/model-router.ts",
  "lib/ai/workspace-byok-dispatch.ts",
  "mobile/constants/byok.ts",
  "mobile/lib/api/byok-vision-client.ts",
];

describe("retired or invalid model IDs", () => {
  for (const file of MODEL_FILES) {
    it(`${file} names no retired or invalid model ID`, () => {
      const src = readFileSync(join(process.cwd(), file), "utf8");
      const found = RETIRED.map((re) => src.match(re)?.[0]).filter(Boolean);
      expect(found).toEqual([]);
    });
  }
});
