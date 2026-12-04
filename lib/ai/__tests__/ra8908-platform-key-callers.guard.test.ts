/**
 * RA-8908: a new caller cannot reach an AI key that RestoreAssist pays for
 * without being written down here.
 *
 * Every file under app/ and lib/ is parsed (comments are not code, and no
 * folder is exempt) for the four ways a platform-paid call can start:
 *
 *   1. naming an AI key or hosted-model variable,
 *   2. building a provider SDK client without passing it a key,
 *   3. importing a module that spends a key of ours by itself,
 *   4. calling one of the functions that hand out or spend the platform key.
 *
 * A failure here means: use the business's own key (resolveWorkspaceAiKey), or
 * if the platform really should pay, add the line below with its reason.
 *
 * Named limit: a variable name assembled at run time is not seen.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();

const ENV_NAMES = new Set([
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GOOGLE_AI_API_KEY",
  "ABLITERATION_API_KEY",
  "GEMMA_API_KEY",
  "GEMMA_ENDPOINT_URL",
  "RESTOREASSIST_AI_API_KEY",
  "RESTOREASSIST_AI_ENDPOINT",
  "PILOT_TESTER_JUDGE_API_KEY",
  "ELEVENLABS_API_KEY",
  "HEYGEN_API_KEY",
]);
const SDK_CLASSES = new Set([
  "Anthropic",
  "OpenAI",
  "GoogleGenAI",
  "GoogleGenerativeAI",
]);
/** Modules that reach a model on a key or host of ours without being given one. */
const OUR_KEY_MODULES =
  /(?:^|\/)(gemma-client|model-router|restoreassist-ai-client|sketch-reader-fallback|openrouter|margot-image-gen|harness\/gate-check|evaluation-harness|prompt-optimizer|testimonial\/transcribe|pilot-tester\/judge|heygen\/client|cron\/board-meeting|cron\/brand-ambassador|cron\/scout-agent)$/;
const PLATFORM_KEY_FUNCTIONS = new Set([
  "takeReportAiKey",
  "takePlatformReportGrant",
  "platformStaffEmbeddingKey",
  "llmClassify",
]);

interface Findings {
  envNames: number;
  keylessClients: number;
  ourKeyImports: string[];
  platformKeyCalls: string[];
}

/** True when the constructor argument hands the SDK a key on every path. */
function passesAKey(
  className: string,
  argument: ts.Expression | undefined,
): boolean {
  if (!argument) return false;
  // This SDK takes the key itself, not an options object.
  if (className === "GoogleGenerativeAI") return true;
  if (ts.isParenthesizedExpression(argument)) {
    return passesAKey(className, argument.expression);
  }
  if (ts.isConditionalExpression(argument)) {
    return (
      passesAKey(className, argument.whenTrue) &&
      passesAKey(className, argument.whenFalse)
    );
  }
  return (
    ts.isObjectLiteralExpression(argument) &&
    argument.properties.some(
      (p) =>
        (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
        p.name.getText() === "apiKey",
    )
  );
}

function scan(fileName: string, source: string): Findings {
  const tree = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: Findings = {
    envNames: 0,
    keylessClients: 0,
    ourKeyImports: [],
    platformKeyCalls: [],
  };
  const ours = new Set<string>();
  // "./gate-check" inside lib/harness is the same module as its alias.
  const modulePath = (specifier: string) =>
    specifier.startsWith(".")
      ? path.posix.join(path.posix.dirname(fileName), specifier)
      : specifier;
  const calls = new Set<string>();

  const visit = (node: ts.Node) => {
    if (
      (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) &&
      ENV_NAMES.has(node.text)
    ) {
      found.envNames += 1;
    }
    if (
      ts.isNewExpression(node) &&
      SDK_CLASSES.has(node.expression.getText()) &&
      !passesAKey(node.expression.getText(), node.arguments?.[0])
    ) {
      found.keylessClients += 1;
    }
    let specifier: ts.Expression | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const typeOnly = ts.isImportDeclaration(node)
        ? node.importClause?.isTypeOnly
        : node.isTypeOnly;
      if (!typeOnly) specifier = node.moduleSpecifier;
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        node.expression.getText() === "require")
    ) {
      specifier = node.arguments[0];
    }
    if (specifier && ts.isStringLiteralLike(specifier)) {
      const match = OUR_KEY_MODULES.exec(modulePath(specifier.text));
      if (match) ours.add(match[1]);
    }
    if (ts.isIdentifier(node) && PLATFORM_KEY_FUNCTIONS.has(node.text)) {
      calls.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  found.ourKeyImports = [...ours].sort();
  found.platformKeyCalls = [...calls].sort();
  return found;
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "__tests__" || entry.name === "node_modules"
        ? []
        : sourceFiles(full);
    }
    return /\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) &&
      !/\.(test|spec)\./.test(entry.name)
      ? [full]
      : [];
  });
}

const SCANNED = ["app", "lib"].flatMap((root) =>
  sourceFiles(path.join(ROOT, root)).map((file) => {
    const relative = path.relative(ROOT, file).split(path.sep).join("/");
    return [relative, scan(relative, fs.readFileSync(file, "utf8"))] as const;
  }),
);

function ledgerOf<T>(pick: (f: Findings) => T | null): Record<string, T> {
  return Object.fromEntries(
    SCANNED.flatMap(([file, findings]) => {
      const value = pick(findings);
      return value === null ? [] : [[file, value]];
    }),
  );
}

describe("the scanner sees each way in", () => {
  const sample = (source: string) => scan("lib/sample.ts", source);

  it("a variable read in every spelling", () => {
    expect(
      sample(`const a = process.env.ANTHROPIC_API_KEY;
        const b = process.env["OPENAI_API_KEY"];
        const { GEMINI_API_KEY } = process.env;`).envNames,
    ).toBe(3);
  });

  it("not a mention in a comment or inside a sentence", () => {
    expect(
      sample(`// ANTHROPIC_API_KEY
        const accept = "image/*";
        /* OPENAI_API_KEY */
        const note = "set ANTHROPIC_API_KEY first";`).envNames,
    ).toBe(0);
  });

  it("a client that would read the environment itself", () => {
    expect(
      sample(`new Anthropic();
        new OpenAI({ timeout: 1 });
        new GoogleGenAI(options);
        new Anthropic(x ? { apiKey } : {});`).keylessClients,
    ).toBe(4);
    expect(
      sample(`new Anthropic({ apiKey });
        new OpenAI({ apiKey: key, baseURL });
        new Anthropic(x ? { apiKey, baseURL } : { apiKey });`).keylessClients,
    ).toBe(0);
  });

  it("a module that spends our key, however it is imported", () => {
    expect(
      sample(`import { routeBasic } from "@/lib/ai/model-router";
        const gemma = await import("./gemma-client");
        export * from "@/lib/ai/restoreassist-ai-client";
        import { runGateCheck } from "./harness/gate-check";
        import type { Task } from "@/lib/ai/openrouter";`).ourKeyImports,
    ).toEqual([
      "gemma-client",
      "harness/gate-check",
      "model-router",
      "restoreassist-ai-client",
    ]);
  });

  it("a caller of the platform key", () => {
    expect(
      sample(`await takeReportAiKey(request, userId, "report-create");`)
        .platformKeyCalls,
    ).toEqual(["takeReportAiKey"]);
  });
});

describe("who can reach a key that RestoreAssist pays for", () => {
  it("reads the scanned tree", () => {
    expect(SCANNED.length).toBeGreaterThan(1000);
  });

  it("names an AI key or hosted-model variable only here", () => {
    expect(ledgerOf((f) => f.envNames || null)).toEqual({
      // THE OWNER of the platform key a customer action may spend.
      "lib/ai/platform-trial-credential.ts": 2,
      // Platform support only.
      "app/api/admin/evaluation/route.ts": 1,
      "app/api/admin/optimize-prompts/route.ts": 1,
      "app/api/admin/vectorise/route.ts": 3,
      "app/api/margot/chat/route.ts": 1,
      "app/api/margot/corpus/status/route.ts": 5,
      "app/api/support/tickets/[id]/draft/route.ts": 1,
      "lib/ai/evaluation-harness.ts": 1,
      "lib/ai/prompt-optimizer.ts": 2,
      "lib/harness/gate-check.ts": 1,
      "lib/margot-image-gen.ts": 1,
      // Signed repository webhook, scheduled jobs and the pilot harness.
      "app/api/webhooks/github/route.ts": 1,
      "lib/cron/board-meeting.ts": 1,
      "lib/cron/brand-ambassador.ts": 1,
      "lib/cron/scout-agent.ts": 2,
      "lib/pilot-tester/judge.ts": 1,
      // Not called from app/ or lib/.
      "lib/ai/auto-classify.ts": 1,
      "lib/testimonial/transcribe.ts": 1,
      // Clients of our own keys and hosts; their importers are listed below.
      "lib/ai/gemma-client.ts": 4,
      "lib/ai/openrouter.ts": 1,
      "lib/ai/restoreassist-ai-client.ts": 10,
      "lib/services/ai/sketch-reader-fallback.ts": 1,
      "lib/heygen/client.ts": 4,
      // Presence checks and the variable catalogue: no model call.
      "lib/connections/status.ts": 1,
      "lib/env.ts": 13,
      "lib/workspace/provider-connections.ts": 1,
    });
  });

  it("never builds a provider client without handing it a key", () => {
    expect(ledgerOf((f) => f.keylessClients || null)).toEqual({
      // Platform support only (reached from the admin evaluation route).
      "lib/ai/evaluation-harness.ts": 1,
    });
  });

  it("imports a module that spends our key only here", () => {
    expect(
      ledgerOf((f) => (f.ourKeyImports.length ? f.ourKeyImports : null)),
    ).toEqual({
      // Platform support only.
      "app/api/admin/evaluation/route.ts": ["evaluation-harness"],
      "app/api/admin/optimize-prompts/route.ts": ["prompt-optimizer"],
      "app/api/harness/gate-check/route.ts": ["harness/gate-check"],
      "app/api/margot/chat/route.ts": ["margot-image-gen", "openrouter"],
      "app/api/margot/hermes-proxy/route.ts": ["openrouter"],
      // Our own public marketing chat.
      "app/api/margot/public-chat/route.ts": ["openrouter"],
      // Passes the business's own key to the client it imports.
      "app/api/assistant/chat/route.ts": ["openrouter"],
      // Scheduled jobs and the pilot harness.
      "app/api/cron/board-meeting/route.ts": ["cron/board-meeting"],
      "app/api/cron/brand-ambassador/route.ts": ["cron/brand-ambassador"],
      "app/api/cron/scout/route.ts": ["cron/scout-agent"],
      "app/api/pilot-tester/judge/route.ts": ["pilot-tester/judge"],
      "app/api/pilot-tester/judge/recovery/[receiptId]/route.ts": [
        "pilot-tester/judge",
      ],
      "lib/cron/index.ts": [
        "cron/board-meeting",
        "cron/brand-ambassador",
        "cron/scout-agent",
      ],
      // RA-8232 backup reader: platform paid, off unless the operator switch is
      // set, and now reached only after the business's own key.
      "app/api/inspections/[id]/sketches/import-from-image/route.ts": [
        "sketch-reader-fallback",
      ],
      "lib/services/ai/import-sketch-from-image.ts": ["sketch-reader-fallback"],
      // Model router and hosted client: existing paths, not changed here.
      "lib/ai/adjuster-agent.ts": ["restoreassist-ai-client"],
      "lib/ai/contents-manifest.ts": ["model-router"],
      "lib/ai/index.ts": ["model-router", "restoreassist-ai-client"],
      "lib/ai/lifecycle/on-close.ts": ["model-router"],
      "lib/ai/model-router.ts": ["gemma-client", "restoreassist-ai-client"],
      "lib/ai/workspace-byok-dispatch.ts": ["model-router"],
      "lib/services/weakness-detection/llm-contradiction-check.ts": [
        "model-router",
      ],
    });
  });

  it("hands out the platform key only to these callers", () => {
    expect(
      ledgerOf((f) =>
        f.platformKeyCalls.length ? f.platformKeyCalls : null,
      ),
    ).toEqual({
      // Defined here and not called from app/ or lib/.
      "lib/ai/auto-classify.ts": ["llmClassify"],
      "lib/ai/platform-trial-credential.ts": [
        "platformStaffEmbeddingKey",
        "takePlatformReportGrant",
      ],
      "lib/ai/report-ai-key.ts": ["takePlatformReportGrant", "takeReportAiKey"],
      // Report actions: one credit is taken first.
      "app/api/reports/route.ts": ["takeReportAiKey"],
      "app/api/reports/[id]/client-summary/route.ts": ["takeReportAiKey"],
      "app/api/reports/generate-enhanced/route.ts": ["takeReportAiKey"],
      "app/api/reports/generate-inspection-report/route.ts": [
        "takeReportAiKey",
      ],
      // Platform support or scheduled work on our own standards corpus.
      "app/api/admin/rag/probe/route.ts": ["platformStaffEmbeddingKey"],
      "app/api/cron/ingest-standards/route.ts": ["platformStaffEmbeddingKey"],
      "app/api/margot/chat/route.ts": ["platformStaffEmbeddingKey"],
      "lib/rag/run-standards-ingest.ts": ["platformStaffEmbeddingKey"],
    });
  });

  it("does not export the raw platform key reader", async () => {
    const owner = await import("@/lib/ai/platform-trial-credential");
    expect(Object.keys(owner)).not.toContain("readPlatformTrialApiKey");
    expect(Object.keys(owner)).not.toContain("tryPlatformTrialApiKey");
  });
});
