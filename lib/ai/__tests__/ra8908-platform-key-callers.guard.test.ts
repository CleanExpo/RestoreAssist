/**
 * RA-8908: a new direct way to an AI key that RestoreAssist pays for has to be
 * written down here.
 *
 * Every source file under app/, lib/, components/ and hooks/, plus proxy.ts and
 * instrumentation.ts, is parsed (comments are not code) for the ways a
 * platform-paid call can start:
 *
 *   1. naming an AI key or hosted-model variable,
 *   2. bringing in a provider SDK,
 *   3. building a provider client,
 *   4. importing a module that spends a key of ours by itself,
 *   5. naming one of the functions that hand out or spend the platform key,
 *   6. taking anything from repository code outside the files parsed here, which
 *      is written out with the names taken.
 *
 * The SDKs read a key from the environment when they are handed none, and no
 * reading of one expression can tell whether a key will be in it. So the guard
 * does not judge what a client is handed: it compares it, as written, with the
 * list below. A new client, or a change to what a client is handed, turns this
 * red until a person writes it down.
 *
 * A failure here means: use the business's own key (resolveWorkspaceAiKey), or
 * if the platform really should pay, change the line below and give its reason.
 *
 * Named limits, none of them seen here:
 *   - it reads the text where a client is built and does not follow a name back
 *     to its value, so a key left empty by a line elsewhere is not seen;
 *   - it does not follow calls, so a new caller of some other function in a
 *     file already listed is seen only for the names and modules watched below;
 *   - a name assembled at run time;
 *   - a second local name given to an SDK class inside a file already listed;
 *   - a model named by a string to the "ai" package;
 *   - code outside the files above is not parsed: what the files above take from
 *     it is written out, but what it does is not seen, and a module loaded whole
 *     shows only as "*".
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

const ROOT = process.cwd();
const PARSED_FOLDERS = ["app", "lib", "components", "hooks"];
const PARSED_FILES = ["proxy.ts", "instrumentation.ts"];

/** The path aliases the application is compiled with, longest first. */
const ALIASES = Object.entries(
  ts.readConfigFile(path.join(ROOT, "tsconfig.json"), ts.sys.readFile).config
    .compilerOptions.paths as Record<string, string[]>,
)
  .map(([name, [target]]) => ({
    prefix: name.replace(/\*$/, ""),
    target: target.replace(/^\.\//, "").replace(/\*$/, ""),
  }))
  .sort((a, b) => b.prefix.length - a.prefix.length);
/** Packages whose source is in this repository. */
const OWN_PACKAGES = fs
  .readdirSync(path.join(ROOT, "packages"))
  .flatMap((folder) => {
    const manifest = path.join(ROOT, "packages", folder, "package.json");
    if (!fs.existsSync(manifest)) return [];
    const { name } = JSON.parse(fs.readFileSync(manifest, "utf8"));
    return [{ name: name as string, target: `packages/${folder}` }];
  });
/** Files that hold no code to run. */
const NOT_CODE = /\.(json|css|scss|svg|png|jpe?g|webp|gif|md|txt|woff2?)$/;

const sdkBuilt = vi.hoisted(() => vi.fn());
vi.mock("openai", () => ({
  default: class {
    constructor(options: unknown) {
      sdkBuilt(options);
    }
  },
}));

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
  // Jev (TypeSafe System One), the learning harness judge.
  "TYPESAFE_API_KEY",
  // Read by the installed SDKs themselves.
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_ADMIN_KEY",
  "GOOGLE_API_KEY",
  "AI_GATEWAY_API_KEY",
]);
/** Packages that can build a client able to read a key from the environment. */
const SDK_PACKAGES =
  /^(?:@anthropic-ai\/[^/]*sdk|openai|@google\/genai|@google\/generative-ai|@ai-sdk\/(?!react$|provider$|provider-utils$)[^/]+)(?:\/|$)/;
/** The name each package's default export is known by here. */
const DEFAULT_EXPORTS: Record<string, string> = {
  "@anthropic-ai/sdk": "Anthropic",
  openai: "OpenAI",
};
const CLIENT_CLASSES = new Set([
  "Anthropic",
  "OpenAI",
  "AzureOpenAI",
  "GoogleGenAI",
  "GoogleGenerativeAI",
]);
const CLIENT_FACTORIES = new Set([
  "createAnthropic",
  "createOpenAI",
  "createGoogleGenerativeAI",
]);
/** Object members that decide which account a client is billed to. */
const AUTH_MEMBERS = new Set([
  "apiKey",
  "authToken",
  "adminAPIKey",
  "credentials",
  "profile",
  "config",
  "workloadIdentity",
  "provider",
  "vertexai",
  "googleAuthOptions",
]);
/** Modules that reach a model on a key or host of ours without being given one. */
const OUR_KEY_MODULES =
  /(?:^|\/)(gemma-client|model-router|restoreassist-ai-client|sketch-reader-fallback|openrouter|margot-image-gen|harness\/gate-check|evaluation-harness|prompt-optimizer|testimonial\/transcribe|pilot-tester\/judge|heygen\/client|cron\/board-meeting|cron\/brand-ambassador|cron\/scout-agent|rag\/run-standards-ingest)$/;
const PLATFORM_KEY_FUNCTIONS = new Set([
  "platformStaffEmbeddingKey",
  "llmClassify",
]);

interface Findings {
  envNames: number;
  sdkImports: string[];
  clients: string[];
  ourKeyImports: string[];
  platformKeyCalls: string[];
  fromOutside: string[];
}

/** Where in the repository an import points, or null for an installed package. */
function repoPath(fileName: string, specifier: string): string | null {
  if (specifier.startsWith(".")) {
    return path.posix.join(path.posix.dirname(fileName), specifier);
  }
  if (specifier.startsWith("/")) return specifier;
  const alias = ALIASES.find(({ prefix }) => specifier.startsWith(prefix));
  if (alias) {
    return path.posix.join(alias.target, specifier.slice(alias.prefix.length));
  }
  const own = OWN_PACKAGES.find(
    ({ name }) => specifier === name || specifier.startsWith(`${name}/`),
  );
  return own ? own.target : null;
}

/** True for repository code that this guard does not parse. */
function isUnparsedCode(target: string | null): boolean {
  if (target === null || NOT_CODE.test(target)) return false;
  if (target.includes("/__tests__/")) return true;
  if (PARSED_FILES.some((file) => file.replace(/\.ts$/, "") === target)) {
    return false;
  }
  return !PARSED_FOLDERS.includes(target.split("/")[0]);
}

/** The names a re-export passes on at run time, or nothing. */
function passedOn(node: ts.ExportDeclaration): string | null {
  if (node.isTypeOnly) return null;
  const clause = node.exportClause;
  if (!clause || ts.isNamespaceExport(clause)) return "re-export *";
  const names = clause.elements
    .filter((element) => !element.isTypeOnly)
    .map((element) => (element.propertyName ?? element.name).text);
  return names.length ? `re-export ${names.join(", ")}` : null;
}

/** The names a load made while running takes: "*" unless it destructures. */
function loaded(node: ts.Node): string {
  let holder = node.parent;
  while (
    holder &&
    (ts.isAwaitExpression(holder) || ts.isParenthesizedExpression(holder))
  ) {
    holder = holder.parent;
  }
  const names =
    holder &&
    ts.isVariableDeclaration(holder) &&
    ts.isObjectBindingPattern(holder.name)
      ? holder.name.elements
          .map((element) =>
            element.dotDotDotToken
              ? `...${element.name.getText()}`
              : (element.propertyName ?? element.name).getText(),
          )
          .join(", ")
      : "*";
  return `${names} (loaded at run time)`;
}

const written = (node: ts.Node) => node.getText().replace(/\s+/g, " ");

/** The part of a client's argument that decides who pays, exactly as written. */
function handedOver(argument: ts.Expression | undefined): string {
  if (!argument) return "nothing";
  if (ts.isParenthesizedExpression(argument)) {
    return handedOver(argument.expression);
  }
  if (ts.isConditionalExpression(argument)) {
    return `${handedOver(argument.whenTrue)} | ${handedOver(argument.whenFalse)}`;
  }
  if (!ts.isObjectLiteralExpression(argument)) return written(argument);
  const members = argument.properties.filter((member) => {
    // A spread or a computed name could carry anything, so it is always shown.
    if (!member.name || ts.isComputedPropertyName(member.name)) return true;
    return AUTH_MEMBERS.has(member.name.getText().replace(/["']/g, ""));
  });
  return members.length
    ? `{ ${members.map(written).join(", ")} }`
    : "{ no key }";
}

/** What an import brings in at run time, or nothing. */
function broughtIn(node: ts.ImportDeclaration): string | null {
  const clause = node.importClause;
  if (!clause) return "side effect";
  if (clause.isTypeOnly) return null;
  const named = clause.namedBindings;
  const bound = [
    ...(clause.name ? ["default"] : []),
    ...(named && ts.isNamespaceImport(named) ? ["*"] : []),
    ...(named && ts.isNamedImports(named)
      ? named.elements
          .filter((element) => !element.isTypeOnly)
          .map((element) => (element.propertyName ?? element.name).text)
      : []),
  ];
  return bound.length ? bound.join(", ") : null;
}

/** Local names that stand for an SDK export in this file. */
function sdkAliases(tree: ts.SourceFile): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const node of tree.statements) {
    if (!ts.isImportDeclaration(node)) continue;
    const from = (node.moduleSpecifier as ts.StringLiteral).text;
    if (!SDK_PACKAGES.test(from)) continue;
    const clause = node.importClause;
    if (clause?.name && DEFAULT_EXPORTS[from]) {
      aliases.set(clause.name.text, DEFAULT_EXPORTS[from]);
    }
    const named = clause?.namedBindings;
    if (named && ts.isNamedImports(named)) {
      for (const element of named.elements) {
        aliases.set(
          element.name.text,
          (element.propertyName ?? element.name).text,
        );
      }
    }
  }
  return aliases;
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
    sdkImports: [],
    clients: [],
    ourKeyImports: [],
    platformKeyCalls: [],
    fromOutside: [],
  };
  const aliases = sdkAliases(tree);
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
    if (ts.isNewExpression(node) || ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : (aliases.get(callee.getText()) ?? callee.getText());
      const builders = ts.isNewExpression(node)
        ? CLIENT_CLASSES
        : CLIENT_FACTORIES;
      if (builders.has(name)) {
        found.clients.push(`${name} ${handedOver(node.arguments?.[0])}`);
      }
    }
    if (ts.isImportDeclaration(node)) {
      const from = (node.moduleSpecifier as ts.StringLiteral).text;
      const bound = SDK_PACKAGES.test(from) ? broughtIn(node) : null;
      if (bound) found.sdkImports.push(`${from}: ${bound}`);
    }
    if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.moduleSpecifier
    ) {
      const from = (node.moduleSpecifier as ts.StringLiteral).text;
      if (SDK_PACKAGES.test(from)) found.sdkImports.push(`${from}: re-export`);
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
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      specifier = node.moduleReference.expression;
    }
    if (specifier && ts.isStringLiteralLike(specifier)) {
      const match = OUR_KEY_MODULES.exec(modulePath(specifier.text));
      if (match) ours.add(match[1]);
      const whileRunning =
        ts.isCallExpression(node) || ts.isImportEqualsDeclaration(node);
      if (whileRunning && SDK_PACKAGES.test(specifier.text)) {
        found.sdkImports.push(`${specifier.text}: loaded at run time`);
      }
      if (isUnparsedCode(repoPath(fileName, specifier.text))) {
        const names = ts.isImportDeclaration(node)
          ? broughtIn(node)
          : ts.isExportDeclaration(node)
            ? passedOn(node)
            : loaded(node);
        if (names) found.fromOutside.push(`${specifier.text}: ${names}`);
      }
    }
    if (
      (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) &&
      PLATFORM_KEY_FUNCTIONS.has(node.text)
    ) {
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

const SCANNED = [
  ...PARSED_FOLDERS.flatMap((root) => sourceFiles(path.join(ROOT, root))),
  ...PARSED_FILES.map((file) => path.join(ROOT, file)),
].map((file) => {
  const relative = path.relative(ROOT, file).split(path.sep).join("/");
  return [relative, scan(relative, fs.readFileSync(file, "utf8"))] as const;
});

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

  it("what a client is handed, whether or not it looks like a key", () => {
    expect(
      sample(`new Anthropic();
        new OpenAI({ timeout: 1 });
        new OpenAI({ apiKey: undefined });
        new OpenAI({ apiKey: process.env.NOT_SET, baseURL });
        new OpenAI({ apiKey, ...rest });
        new GoogleGenAI(options);
        new GoogleGenerativeAI(undefined as never);
        new Anthropic(x ? { apiKey, baseURL } : {});`).clients,
    ).toEqual([
      "Anthropic nothing",
      "OpenAI { no key }",
      "OpenAI { apiKey: undefined }",
      "OpenAI { apiKey: process.env.NOT_SET }",
      "OpenAI { apiKey, ...rest }",
      "GoogleGenAI options",
      "GoogleGenerativeAI undefined as never",
      "Anthropic { apiKey } | { no key }",
    ]);
  });

  it("a client under another name, and a provider factory", () => {
    expect(
      sample(`import O from "openai";
        import { createOpenAI as make } from "@ai-sdk/openai";
        import * as google from "@google/genai";
        new O();
        make({ apiKey });
        new google.GoogleGenAI({ apiKey: k });
        new Anthropic.APIConnectionTimeoutError();`).clients,
    ).toEqual([
      "OpenAI nothing",
      "createOpenAI { apiKey }",
      "GoogleGenAI { apiKey: k }",
    ]);
  });

  it("every way a provider SDK is brought in, types aside", () => {
    expect(
      sample(`import type { A } from "openai";
        import { type B } from "openai";
        import { useChat } from "@ai-sdk/react";
        import Anthropic from "@anthropic-ai/sdk";
        import { openai } from "@ai-sdk/openai";
        export * from "@google/genai";
        const m = await import("openai");
        const r = require("@google/generative-ai");
        import X = require("@anthropic-ai/vertex-sdk");`).sdkImports,
    ).toEqual([
      "@anthropic-ai/sdk: default",
      "@ai-sdk/openai: openai",
      "@google/genai: re-export",
      "openai: loaded at run time",
      "@google/generative-ai: loaded at run time",
      "@anthropic-ai/vertex-sdk: loaded at run time",
    ]);
  });

  it("a module that spends our key, however it is imported", () => {
    expect(
      sample(`import { routeBasic } from "@/lib/ai/model-router";
        const gemma = await import("./gemma-client");
        export * from "@/lib/ai/restoreassist-ai-client";
        import { runGateCheck } from "./harness/gate-check";
        import { runStandardsIngest } from "@/lib/rag/run-standards-ingest";
        import type { Task } from "@/lib/ai/openrouter";`).ourKeyImports,
    ).toEqual([
      "gemma-client",
      "harness/gate-check",
      "model-router",
      "rag/run-standards-ingest",
      "restoreassist-ai-client",
    ]);
  });

  it("what is taken from repository code outside the parsed files", () => {
    expect(
      scan(
        "lib/rag/sample.ts",
        `import { chunkText, main } from "@/scripts/lib/ingest-iicrc";
        import tool from "../../scripts/tool";
        import * as pilot from "@restoreassist/pilot-tester";
        export { run as go } from "../../scripts/runner";
        export * from "@/scripts/all";
        const { lazy, other: o } = await import("@/scripts/lazy");
        const whole = require("../../tools/thing");
        import content from "@/content/page";
        import type { T } from "@/scripts/types";
        import { type U } from "@/scripts/more-types";
        import list from "../../data/list.json";
        import near from "./near";
        import there from "@/lib/there";
        import up from "../ai/up";
        import installed from "zod";`,
      ).fromOutside,
    ).toEqual([
      "@/scripts/lib/ingest-iicrc: chunkText, main",
      "../../scripts/tool: default",
      "@restoreassist/pilot-tester: *",
      "../../scripts/runner: re-export run",
      "@/scripts/all: re-export *",
      "@/scripts/lazy: lazy, other (loaded at run time)",
      "../../tools/thing: * (loaded at run time)",
      "@/content/page: default",
    ]);
  });

  it("a caller of the platform key", () => {
    expect(
      sample(`await llmClassify(photo);
        owner["platformStaffEmbeddingKey"]();`).platformKeyCalls,
    ).toEqual(["llmClassify", "platformStaffEmbeddingKey"]);
  });
});

describe("who can reach a key that RestoreAssist pays for", () => {
  it("reads the scanned tree", () => {
    expect(SCANNED.length).toBeGreaterThan(1000);
  });

  it("names an AI key or hosted-model variable only here", () => {
    expect(ledgerOf((f) => f.envNames || null)).toEqual({
      // Recognises the platform key, and reads the embedding key for staff work.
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
      "lib/env.ts": 15,
      "lib/workspace/provider-connections.ts": 1,
      // Learning harness judge (Jev). Run only by scripts/learning-harness-run.ts
      // and the nightly workflow; no route imports it; dark without its key.
      "lib/knowledge-factory/harness/jev-judge.ts": 4,
    });
  });

  it("takes only this from repository code outside the parsed files", () => {
    // Chunking and storage helpers of the ingest script. Its main() is not
    // taken: that one embeds with whatever OPENAI_API_KEY its process has.
    const ingest =
      "@/scripts/lib/ingest-iicrc: chunkText, extractSection, buildContentHash, upsertChunk, assertEmbeddingShape, parseProvenance";
    // Photo label lists and their checks.
    const labels =
      "@/types/inspection-photo-labels: DamageCategory, DamageClass, RoomType, MoistureSource, AffectedMaterial, SurfaceOrientation, DamageExtentEstimate, SecondaryDamageIndicator, PhotoStage, CaptureAngle, LabelledBy";
    expect(
      ledgerOf((f) => (f.fromOutside.length ? f.fromOutside : null)),
    ).toEqual({
      "app/api/cron/ingest-standards/route.ts": [ingest],
      "app/api/inspections/[id]/photos/[photoId]/labels/route.ts": [
        `${labels}, hasStopWorkIndicator, validateCrossFieldRules`,
      ],
      "app/dashboard/inspections/[id]/photos/page.tsx": [
        `${labels}, InspectionPhotoLabelPatch`,
      ],
      "lib/rag/run-standards-ingest.ts": [ingest],
    });
  });

  it("brings in a provider SDK only here", () => {
    const anthropic = "@anthropic-ai/sdk: default";
    const openai = "openai: default";
    expect(
      ledgerOf((f) => (f.sdkImports.length ? f.sdkImports : null)),
    ).toEqual({
      "app/api/ai/voice-note-transcribe/route.ts": [openai],
      "app/api/chatbot/route.ts": [anthropic],
      "app/api/margot/chat/route.ts": ["@google/genai: GoogleGenAI"],
      "app/api/webhooks/github/route.ts": [anthropic],
      "lib/agents/ai-bridge.ts": [anthropic],
      "lib/ai-provider.ts": [
        anthropic,
        openai,
        "@google/generative-ai: GoogleGenerativeAI",
      ],
      "lib/ai/auto-classify.ts": [anthropic],
      "lib/ai/byok-client.ts": [anthropic],
      "lib/ai/byok-vision-client.ts": [
        anthropic,
        openai,
        "@google/generative-ai: GoogleGenerativeAI, Part",
      ],
      "lib/ai/client-summary.ts": [anthropic],
      "lib/ai/evaluation-harness.ts": ["@anthropic-ai/sdk: loaded at run time"],
      "lib/ai/gemma-client.ts": [openai],
      "lib/ai/openrouter.ts": ["@ai-sdk/openai: createOpenAI"],
      "lib/ai/prompt-optimizer.ts": [anthropic],
      "lib/anthropic-models.ts": [anthropic],
      "lib/anthropic.ts": [anthropic],
      "lib/anthropic/features/prompt-cache.ts": [anthropic],
      "lib/assessments/ai-prose.ts": [anthropic],
      "lib/claim-analysis-engine.ts": [anthropic],
      "lib/cron/board-meeting.ts": [anthropic],
      "lib/cron/brand-ambassador.ts": [anthropic],
      "lib/cron/scout-agent.ts": [anthropic],
      "lib/gap-analysis.ts": [anthropic],
      "lib/harness/gate-check.ts": [anthropic],
      "lib/live-teacher/claude-cloud.ts": [anthropic],
      "lib/live-teacher/openrouter-cloud.ts": [openai],
      "lib/margot-image-gen.ts": ["@google/genai: GoogleGenAI"],
      "lib/pilot-tester/judge.ts": [anthropic],
      "lib/rag/embed.ts": [openai],
      "lib/revolutionary-gap-analysis.ts": [anthropic],
      "lib/services/ai/anthropic-gateway.ts": [anthropic],
      "lib/testimonial/transcribe.ts": ["openai: default, toFile"],
      "lib/third-party-report/extract.ts": [anthropic],
    });
  });

  it("hands every provider client exactly what is written here", () => {
    const ourAnthropic = "Anthropic { apiKey: process.env.ANTHROPIC_API_KEY }";
    const given = "Anthropic { apiKey }";
    expect(ledgerOf((f) => (f.clients.length ? f.clients : null))).toEqual({
      // A key the caller was given.
      "app/api/ai/voice-note-transcribe/route.ts": [
        "OpenAI { apiKey: workspaceKey.apiKey }",
      ],
      "lib/agents/ai-bridge.ts": [given],
      "lib/ai-provider.ts": [
        "Anthropic { apiKey: integration.apiKey }",
        "OpenAI { apiKey: integration.apiKey }",
        "OpenAI { apiKey: integration.apiKey }",
        "OpenAI { apiKey: integration.apiKey }",
        "GoogleGenerativeAI integration.apiKey",
      ],
      "lib/ai/byok-client.ts": ["Anthropic { apiKey: req.apiKey }"],
      "lib/ai/byok-vision-client.ts": [
        given,
        "OpenAI { apiKey }",
        "GoogleGenerativeAI apiKey",
        "OpenAI { apiKey }",
      ],
      "lib/ai/openrouter.ts": ["createOpenAI { apiKey }"],
      "lib/anthropic.ts": [given],
      "lib/assessments/ai-prose.ts": [given],
      "lib/claim-analysis-engine.ts": [given, given],
      "lib/gap-analysis.ts": ["Anthropic { apiKey: anthropicApiKey }"],
      "lib/live-teacher/claude-cloud.ts": [
        "Anthropic { apiKey: input.apiKey }",
      ],
      "lib/live-teacher/openrouter-cloud.ts": [
        "OpenAI { apiKey: input.apiKey, ...(endpoint.headers ? { defaultHeaders: endpoint.headers } : {}) }",
      ],
      "lib/rag/embed.ts": ["OpenAI { apiKey }"],
      "lib/revolutionary-gap-analysis.ts": [
        "Anthropic { apiKey: anthropicApiKey }",
      ],
      "lib/services/ai/anthropic-gateway.ts": [
        "Anthropic { apiKey } | { apiKey }",
        given,
        given,
      ],
      // A key or host of ours: platform support, signed webhook, scheduled
      // jobs, pilot harness, or not called from app/ or lib/.
      "app/api/margot/chat/route.ts": ["GoogleGenAI { apiKey }"],
      "app/api/webhooks/github/route.ts": [ourAnthropic],
      "lib/ai/auto-classify.ts": [ourAnthropic],
      "lib/ai/evaluation-harness.ts": ["Anthropic nothing"],
      "lib/ai/gemma-client.ts": ["OpenAI { apiKey }"],
      "lib/ai/prompt-optimizer.ts": [ourAnthropic],
      "lib/cron/board-meeting.ts": [ourAnthropic],
      "lib/cron/brand-ambassador.ts": [ourAnthropic],
      "lib/cron/scout-agent.ts": [ourAnthropic],
      "lib/harness/gate-check.ts": [given],
      "lib/margot-image-gen.ts": ["GoogleGenAI { apiKey }"],
      "lib/pilot-tester/judge.ts": [given],
      "lib/testimonial/transcribe.ts": [
        "OpenAI { apiKey: process.env.OPENAI_API_KEY }",
      ],
    });
  });

  it("imports a module that spends our key only here", () => {
    expect(
      ledgerOf((f) => (f.ourKeyImports.length ? f.ourKeyImports : null)),
    ).toEqual({
      // Platform support only.
      "app/api/admin/evaluation/route.ts": ["evaluation-harness"],
      "app/api/admin/optimize-prompts/route.ts": ["prompt-optimizer"],
      "app/api/admin/rag/ingest/route.ts": ["rag/run-standards-ingest"],
      "app/api/harness/gate-check/route.ts": ["harness/gate-check"],
      "app/api/margot/chat/route.ts": ["margot-image-gen", "openrouter"],
      "app/api/margot/hermes-proxy/route.ts": ["openrouter"],
      // Our own public marketing chat.
      "app/api/margot/public-chat/route.ts": ["openrouter"],
      // Passes the business's own key to the client it imports.
      "app/api/assistant/chat/route.ts": ["openrouter"],
      // Passes the business's own OpenRouter key to the client it imports.
      "lib/office-agents/ask.ts": ["openrouter"],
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
      // lib/ai/contents-manifest.ts no longer imports the router: its caller
      // passes the workspace dispatcher (budget enforced, usage logged).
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
      ledgerOf((f) => (f.platformKeyCalls.length ? f.platformKeyCalls : null)),
    ).toEqual({
      // Defined here and not called from app/ or lib/.
      "lib/ai/auto-classify.ts": ["llmClassify"],
      "lib/ai/platform-trial-credential.ts": ["platformStaffEmbeddingKey"],
      // Platform support or scheduled work on our own standards corpus.
      "app/api/admin/rag/probe/route.ts": ["platformStaffEmbeddingKey"],
      "app/api/cron/ingest-standards/route.ts": ["platformStaffEmbeddingKey"],
      "app/api/margot/chat/route.ts": ["platformStaffEmbeddingKey"],
      "lib/rag/run-standards-ingest.ts": ["platformStaffEmbeddingKey"],
    });
  });

  // The four report actions run on the business's own key only.
  it.each([
    "app/api/reports/route.ts",
    "app/api/reports/generate-enhanced/route.ts",
    "app/api/reports/generate-inspection-report/route.ts",
    "app/api/reports/generate-inspection-report/provider.ts",
    "app/api/reports/[id]/client-summary/route.ts",
  ])("the report action file %s reaches for no key of ours", (file) => {
    const found = SCANNED.find(([name]) => name === file)?.[1];
    expect(found).toMatchObject({
      envNames: 0,
      clients: [],
      ourKeyImports: [],
      platformKeyCalls: [],
    });
  });

  // A new export here could hand the key to a caller under a name that is not
  // watched above, so each module's exports are written out in full.
  it("exports only this from the owner of the platform key", async () => {
    const owner = await import("@/lib/ai/platform-trial-credential");
    expect(Object.keys(owner).sort()).toEqual([
      "describeFundedTrial",
      "hasReportGenerationCredential",
      "isFundedTrialAccount",
      "isPlatformTrialKey",
      "platformStaffEmbeddingKey",
    ]);
  });

  it("exports only this from the own embedding key helper", async () => {
    const helper = await import("@/lib/ai/own-embedding-key");
    expect(Object.keys(helper).sort()).toEqual(["resolveOwnEmbeddingKey"]);
  });
});

// The SDK reads the environment when it is handed no key, so the one client
// that takes its key as an argument refuses an empty one before building.
describe("the embedding client", () => {
  it.each([
    ["an empty key", ""],
    ["no key at all", undefined],
  ])("is never built with %s", async (_case, key) => {
    const { embedText, embedBatch } = await import("@/lib/rag/embed");

    await expect(embedText("text", key as string)).rejects.toThrow(
      "explicit API key",
    );
    await expect(embedBatch(["text"], key as string)).rejects.toThrow(
      "explicit API key",
    );
    expect(sdkBuilt).not.toHaveBeenCalled();
  });
});
