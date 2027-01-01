/**
 * RA-7968 - every client that can be refused because a job is finished is on
 * the register, as handled or as unchanged with a reason.
 *
 * Limit: an address built with no recognisable route text is not seen.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import registry from "@/config/evidence-client-callers.json";
import { clientProblems, handledIds } from "../../scripts/ci/lib/finished-job-clients.mjs";

const ROOTS = ["app", "components", "lib", "hooks"];
type Caller = { handled?: string[]; unchanged?: string };
const callers = registry.callers as Record<string, Caller>;

const patterns = [
  ...registry.routes.map(({ match }) =>
    match
      .replaceAll("<seg>", "(?:\\$\\{[^}]*\\}|[^/`'\"\\s]+)")
      .replaceAll("<end>", "(?=/?[`'\"?]|\\$\\{)"),
  ),
  `(?:from|import\\()\\s*["'][^"']*/(?:${registry.senders.join("|")})["']`,
].map((source) => new RegExp(source));

const calls = (source: string) => {
  const code = source.replace(/^\s*(?:\/\/|\/?\*).*$/gm, "");
  return patterns.some((pattern) => pattern.test(code));
};

function sources(): Map<string, string> {
  const found = new Map<string, string>();
  for (const root of ROOTS) {
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      const file = path.join(entry.parentPath, entry.name).split(path.sep).join("/");
      if (!entry.isFile() || !/\.tsx?$/.test(file)) continue;
      if (file.startsWith("app/api/") || /__tests__\/|\.test\.tsx?$/.test(file)) continue;
      found.set(file, readFileSync(file, "utf8"));
    }
  }
  return found;
}

function registerProblems(files: Map<string, string>, listed: Record<string, Caller>) {
  const problems: string[] = [];
  for (const [file, source] of files) {
    if (calls(source) && !listed[file]) problems.push(`not registered: ${file}`);
  }
  for (const [file, caller] of Object.entries(listed)) {
    if (!calls(files.get(file) ?? "")) problems.push(`no longer a caller: ${file}`);
    if (!caller.handled?.length === !caller.unchanged?.trim()) {
      problems.push(`needs client ids or a reason: ${file}`);
    }
  }
  return problems;
}

describe("RA-7968 finished-job caller register", () => {
  const files = sources();

  it("lists every caller and nothing else", () => {
    expect(files.size).toBeGreaterThan(1000);
    expect(registerProblems(files, callers)).toEqual([]);
  });

  it.each([
    ["a direct call", "fetch(`/api/inspections/${id}/moisture`, { method: 'POST' })"],
    ["an address with a query", "fetch(`/api/inspections/${job.id}/photos?x=1`)"],
    ["an address with a closing slash", "fetch(`/api/inspections/${id}/moisture/`)"],
    ["an encoded id", "fetch(`/api/inspections/${encodeURIComponent(id)}/evidence`)"],
    ["a table of routes", 'const TYPES = [{ route: "mould-remediation" }];'],
    ["a shared sender", 'import { queueEvidenceUpload } from "@/lib/evidence-upload-queue";'],
    ["a sender loaded later", 'await import("@/lib/nir-sync-queue")'],
  ])("catches an unlisted file that uses %s", (_name, source) => {
    const planted = new Map(files).set("components/New.tsx", source);
    expect(registerProblems(planted, callers)).toEqual(["not registered: components/New.tsx"]);
  });

  it("ignores a route named only in a comment", () => {
    const planted = new Map(files).set("components/New.tsx", " * `/api/inspections/x/moisture`\n");
    expect(registerProblems(planted, callers)).toEqual([]);
  });

  it("ignores an edit to one existing reading", () => {
    const source = "fetch(`/api/inspections/${id}/moisture/${readingId}`, { method: 'PATCH' })";
    const planted = new Map(files).set("components/New.tsx", source);
    expect(registerProblems(planted, callers)).toEqual([]);
  });

  it("catches a listing whose file has gone or stopped calling", () => {
    expect(registerProblems(files, { ...callers, "lib/gone.ts": { unchanged: "x" } })).toEqual([
      "no longer a caller: lib/gone.ts",
    ]);
  });

  it("catches a listing with neither ids nor a reason", () => {
    const file = "components/Tier3Questions.tsx";
    expect(registerProblems(files, { ...callers, [file]: {} })).toEqual([
      `needs client ids or a reason: ${file}`,
    ]);
  });
});

/** The text of every call to a function, brackets matched. */
function callsTo(name: string, source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(new RegExp(`(?<!function )\\b${name}\\(`, "g"))) {
    let depth = 1;
    let at = match.index + match[0].length;
    while (depth > 0 && at < source.length) {
      if (source[at] === "(") depth++;
      if (source[at] === ")") depth--;
      at++;
    }
    found.push(source.slice(match.index, at));
  }
  return found;
}
/** Every node of a file, comments and strings told apart from code. */
function nodesOf(file: string, source: string): ts.Node[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: ts.Node[] = [];
  const visit = (node: ts.Node) => {
    found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}
const isStatus = (node: ts.Node) => ["423", "FINISHED_JOB_STATUS"].includes(node.getText());
const testsStatusItself = (file: string, source: string) =>
  /\b(?:423|FINISHED_JOB_STATUS)\b/.test(source) &&
  nodesOf(file, source).some(
    (node) =>
      (ts.isBinaryExpression(node) &&
        /^[!=]==?$/.test(node.operatorToken.getText()) &&
        (isStatus(node.left) || isStatus(node.right))) ||
      (ts.isCaseClause(node) && isStatus(node.expression)),
  );

/**
 * Work on a capture screen is sent with `sendAs`, which refuses once the
 * account has changed. A write sent with plain `fetch` is listed here with why
 * the person who presses the button is the right sender.
 */
const PLAIN_SENDS: Record<string, Record<string, string>> = {
  "app/dashboard/inspections/[id]/capture/page.tsx": {
    'UNKNOWN `/api/inspections/${inspectionId}/workflow`':
      "A read: its options carry only a time limit.",
    'POST `/api/inspections/${inspectionId}/workflow`':
      "Starts the checklist. It carries no evidence.",
    'PATCH `/api/inspections/${inspectionId}/workflow`':
      "Marks a step done or skipped when pressed. It carries no evidence.",
    'DELETE `/api/inspections/${inspectionId}/evidence`':
      "Removes one saved item when pressed.",
    'POST `/api/inspections/${inspectionId}/submit`':
      "Submits the job when pressed.",
  },
  "app/dashboard/inspections/[id]/voice/page.tsx": {
    'send: typeof fetch = fetch':
      "Start Session opens a session when pressed. A renewal for kept words passes sendAs.",
  },
  "components/inspection/ClientEvidenceReviewPanel.tsx": {
    'POST `/api/inspections/${inspectionId}/evidence/promote-client`':
      "Accepts the client's photos when pressed.",
  },
  "components/inspection/MeterPhotoCapture.tsx": {
    'POST "/api/vision/extract-reading"':
      "Reads the number off the photo. It saves nothing.",
  },
  "components/inspection/NIRClaimAssessmentPanel.tsx": {
    'POST `/api/inspections/${inspectionId}/contents-pack-out`':
      "Contents items are not in this change; named in its follow-up.",
    'PATCH `/api/inspections/${inspectionId}/contents-pack-out/${encodeURIComponent(itemId)}`':
      "Links a photo already saved on the job.",
  },
  "components/portal/ClientPortalUpload.tsx": {
    'POST `/api/portal/${token}/evidence`':
      "The client's link has no account.",
  },
  "components/sketch/SketchEditorV2.tsx": {
    'captureMode ? fetch : sendAs(capturedBy)':
      "A homeowner's link has no account.",
    'PATCH `/api/inspections/${inspectionId}/sketches/${sketchId}/evidence-pins/${id}`':
      "Moves a saved pin when dragged.",
    'DELETE `/api/inspections/${inspectionId}/sketches/${sketchId}/evidence-pins/${id}`':
      "Removes a saved pin when pressed.",
    'POST `/api/inspections/${inspectionId}/sketches/pdf`':
      "Makes a PDF. It saves no evidence.",
    'POST `/api/inspections/${inspectionId}/sketches/import-from-image`':
      "Reads rooms from an image as soon as it is chosen.",
  },
};

/** Each plain `fetch` in a screen that is not clearly a read, by what it sends. */
function plainSends(file: string, source: string): string[] {
  const found: string[] = [];
  const short = (node: ts.Node) => node.getText().replace(/\s+/g, " ");
  for (const node of nodesOf(file, source)) {
    if (!ts.isIdentifier(node) || node.text !== "fetch" || ts.isTypeQueryNode(node.parent)) continue;
    const callee = ts.isPropertyAccessExpression(node.parent) ? node.parent : node;
    const call = callee.parent;
    if (!ts.isCallExpression(call) || call.expression !== callee) {
      found.push(short(callee.parent));
      continue;
    }
    const [address, init] = call.arguments;
    if (!init) continue;
    let method = "UNKNOWN";
    if (ts.isObjectLiteralExpression(init) && !init.properties.some(ts.isSpreadAssignment)) {
      const named = init.properties.find((property) => property.name?.getText() === "method");
      if (!named) method = "GET";
      else if (ts.isPropertyAssignment(named) && ts.isStringLiteralLike(named.initializer)) {
        method = named.initializer.text.toUpperCase();
      }
    }
    if (method !== "GET") found.push(`${method} ${short(address)}`);
  }
  return found;
}
const senderProblems = (
  files: Map<string, string>,
  listed: Record<string, Caller>,
  allowed = PLAIN_SENDS,
) => {
  const problems: string[] = [];
  for (const [file, caller] of Object.entries(listed)) {
    if (!isScreen(file) || !caller.handled) continue;
    const sends = plainSends(file, files.get(file) ?? "");
    const reasons = allowed[file] ?? {};
    for (const send of sends) if (!reasons[send]) problems.push(`sent as whoever is signed in: ${file}: ${send}`);
    for (const send of Object.keys(reasons)) if (!sends.includes(send)) problems.push(`no longer sent: ${file}: ${send}`);
  }
  return problems;
};

const QUEUES = ["queueWrite", "queueEvidenceUpload", "enqueueSketchSave"];
const isScreen = (file: string) => /^(app|components)\//.test(file);
const queueCalls = (source: string) => QUEUES.flatMap((name) => callsTo(name, source));
const screenProblems = (files: Map<string, string>) =>
  [...files]
    .filter(([file]) => isScreen(file))
    .flatMap(([file, source]) => [
      ...queueCalls(source)
        .filter((call) => !/\bcapturedBy\b/.test(call))
        .map(() => `queues without the capturer: ${file}`),
      ...(testsStatusItself(file, source) ? [`compares the status itself: ${file}`] : []),
    ]);

describe("RA-7968 screens and the queues", () => {
  const files = sources();

  it("names the capturer on every queue call and never tests the status itself", () => {
    const calls = [...files].filter(([file]) => isScreen(file)).flatMap(([, text]) => queueCalls(text));
    expect(calls.length).toBeGreaterThanOrEqual(8);
    expect(screenProblems(files)).toEqual([]);
  });

  it.each([
    ["await queueWrite({ id, payload: fix(value) });", "queues without the capturer"],
    ["if (entry.rejectedStatus === FINISHED_JOB_STATUS) hold();", "compares the status itself"],
    ["if (res.status === 423) hold();", "compares the status itself"],
    ["if (res.status===423) hold();", "compares the status itself"],
    ["if (FINISHED_JOB_STATUS !== res.status) show();", "compares the status itself"],
    ["switch (res.status) { case 423: hold(); }", "compares the status itself"],
  ])("catches %s", (source, problem) => {
    const planted = new Map(files).set("components/New.tsx", source);
    expect(screenProblems(planted)).toEqual([`${problem}: components/New.tsx`]);
  });
});

describe("RA-7968 who a capture screen sends as", () => {
  const files = sources();
  const listed = { "components/New.tsx": { handled: ["new"] } };
  const problems = (source: string) =>
    senderProblems(new Map([["components/New.tsx", source]]), listed, {});

  it("sends captured work only as the person who captured it", () => {
    expect(senderProblems(files, callers)).toEqual([]);
  });

  it.each([
    ["an address in a variable", 'await fetch(endpoint, { method: "POST" })', "POST endpoint"],
    ["no space or a lower case method", "fetch(url,{method:'post'})", "POST url"],
    ["a method that is worked out", "fetch(url, { method: verb })", "UNKNOWN url"],
    ["options built elsewhere", "fetch(url, options)", "UNKNOWN url"],
    ["options spread in", "fetch(url, { ...options })", "UNKNOWN url"],
    ["the window's own", 'window.fetch(url, { method: "PUT" })', "PUT url"],
    ["fetch handed to a sender", "upload(id, file, key, fetch)", "upload(id, file, key, fetch)"],
    ["fetch under another name", "const send = fetch;", "send = fetch"],
  ])("catches %s", (_name, source, send) => {
    expect(problems(source)).toEqual([`sent as whoever is signed in: components/New.tsx: ${send}`]);
  });

  it("leaves reads, types, comments and sendAs alone", () => {
    const source = `
      // fetch(url, { method: "POST" })
      type Send = typeof fetch;
      fetch(url);
      fetch(url, { cache: "no-store" });
      sendAs(capturedBy)(url, { method: "POST" });`;
    expect(problems(source)).toEqual([]);
  });

  it("catches a reason for a send that has gone", () => {
    const stale = { "components/New.tsx": { "POST url": "x" } };
    expect(senderProblems(new Map([["components/New.tsx", ""]]), listed, stale)).toEqual([
      "no longer sent: components/New.tsx: POST url",
    ]);
  });
});

/** Screens that hold a capture but no field anyone can edit, or save it another way. */
const NO_DRAFT_FIELDS: Record<string, string> = {
  "app/dashboard/inspections/[id]/capture/page.tsx": "holds a finished file; its details are typed in MetadataCaptureForm",
  "app/dashboard/inspections/[id]/voice/page.tsx": "holds one spoken note as it was heard",
  "components/inspection/ContentsItemPhoto.tsx": "holds one chosen photo",
  "components/inspection/DryingGoalPanel.tsx": "holds a sign-off's answers and tick, cleared when someone else signs in",
  "components/inspection/InspectionPhotoUploadControl.tsx": "holds the chosen photos",
  "components/sketch/SketchEditorV2.tsx": "a shared drawing; an unsent edit is saved for its author when the account changes",
};
const lockProblems = (files: Map<string, string>, allowed = NO_DRAFT_FIELDS) => {
  const holds = (source: string) => /\b(?:CaptureOwner|useCaptureOwner)\b/.test(source);
  const locks = (source: string) => /<DraftAuthorLock\s+locked=\{|\bsomeoneElses=\{/.test(source);
  return [
    ...[...files]
      .filter(([file, source]) => isScreen(file) && holds(source) && !locks(source) && !allowed[file])
      .map(([file]) => `no lock: ${file}`),
    ...[...files]
      .filter(([file, source]) => isScreen(file) && /\buseCaptureOwner\(/.test(source) && !/\bonEdit=\{/.test(source))
      .map(([file]) => `lock does not see edits: ${file}`),
    ...Object.keys(allowed)
      .filter((file) => !holds(files.get(file) ?? ""))
      .map((file) => `no longer holds a capture: ${file}`),
  ];
};

/** Buttons that throw a held draft away, outside the lock, with nothing to stop the next person. */
const discardProblems = (files: Map<string, string>) =>
  [...files]
    .filter(([file, source]) => isScreen(file) && /\b(?:CaptureOwner|useCaptureOwner|someoneElses)\b/.test(source))
    .flatMap(([file, source]) => {
      const open = source.replace(/<DraftAuthorLock\b[\s\S]*?<\/DraftAuthorLock>/g, "");
      const buttons = [...open.matchAll(/<(button|Button)\b[\s\S]*?<\/\1>/g)].map(([element]) => element);
      return buttons
        .filter((element) =>
          /onClick=\{(?:\(\) => (?:void )?)?(?:onCancel|closeUnsaved|discard\w*)\b/.test(element) ||
          (/onClick=\{reset\}/.test(element) && /\b(?:Cancel|Clear)\b/.test(element)))
        .filter((element) => !/disabled=\{[^}]*omeoneElses/.test(element))
        .map((element) => `anyone can discard: ${file}: ${element.replace(/\s+/g, " ").slice(0, 80)}`);
    });

/**
 * `beginCapture()` starts a new capture whatever the screen already holds, so a
 * screen that holds one replaceable file must call `beginReplacement` instead.
 * `held ??= beginCapture()` and `held ?? beginCapture()` keep what is held.
 */
const FRESH_STARTS: Record<string, string> = {
  "app/dashboard/inspections/[id]/capture/page.tsx": "refuses a new capture while a photo or a form is open",
  "app/dashboard/inspections/[id]/voice/page.tsx": "each spoken note is kept beside the others",
  "components/inspection/DryingGoalPanel.tsx": "a tick is the signer's own; another person's has already been cleared",
  "components/inspection/InspectionPhotoUploadControl.tsx": "chosen photos are added to the list",
  "components/sketch/SketchEditorV2.tsx": "refuses a new pin while one is waiting; edits are saved for their author",
};
const freshStartProblems = (files: Map<string, string>, allowed = FRESH_STARTS) => {
  const starts = (file: string, source: string) =>
    source.includes("beginCapture") &&
    nodesOf(file, source).some(
      (node) =>
        ts.isIdentifier(node) &&
        node.text === "beginCapture" &&
        !ts.isImportSpecifier(node.parent) &&
        !(
          ts.isCallExpression(node.parent) &&
          ts.isBinaryExpression(node.parent.parent) &&
          ["??", "??="].includes(node.parent.parent.operatorToken.getText()) &&
          node.parent.parent.right === node.parent
        ),
    );
  return [
    ...[...files]
      .filter(([file, source]) => isScreen(file) && !allowed[file] && starts(file, source))
      .map(([file]) => `can replace a held draft: ${file}`),
    ...Object.keys(allowed)
      .filter((file) => !starts(file, files.get(file) ?? ""))
      .map((file) => `no longer starts a capture: ${file}`),
  ];
};

describe("RA-7968 one draft, one author", () => {
  it("no screen lets the next person replace a held file", () => {
    expect(freshStartProblems(sources())).toEqual([]);
  });

  it.each([
    ["a new capture", "const by = beginCapture();", 1],
    ["one handed on", "start(beginCapture);", 1],
    ["one under another condition", "const by = ready ? beginCapture() : null;", 1],
    ["one that keeps the holder", "held.current ??= beginCapture(); send(held ?? beginCapture());", 0],
    ["the shared rule", "const by = beginReplacement(held);", 0],
    ["a comment", "// beginCapture()", 0],
  ])("on %s", (_name, source, count) => {
    expect(freshStartProblems(new Map([["components/New.tsx", source]]), {})).toHaveLength(count);
  });

  it("catches a reason that is out of date", () => {
    expect(freshStartProblems(new Map(), { "components/New.tsx": "gone" })).toEqual([
      "no longer starts a capture: components/New.tsx",
    ]);
  });

  it("no screen lets the next person throw a held draft away", () => {
    expect(discardProblems(sources())).toEqual([]);
  });

  it("catches a new discard button, and accepts one that waits for the author", () => {
    const form = "components/New.tsx";
    const page = (more: string) => new Map([[form, `useCaptureOwner(x); <Button onClick={discardDraft}${more}>Discard</Button>`]]);
    expect(discardProblems(page(""))).toHaveLength(1);
    expect(discardProblems(page(" disabled={busy}"))).toHaveLength(1);
    expect(discardProblems(page(" disabled={busy || someoneElses}"))).toEqual([]);
  });

  it("every screen that holds a person's draft locks it for anyone else", () => {
    expect(lockProblems(sources())).toEqual([]);
  });

  it("catches a new screen with no lock, and a reason that is out of date", () => {
    const form = "components/New.tsx";
    const holds = "const { captureOwner } = useCaptureOwner(dirty);";
    const unseen = `lock does not see edits: ${form}`;
    expect(lockProblems(new Map([[form, holds]]), {})).toEqual([`no lock: ${form}`, unseen]);
    expect(lockProblems(new Map([[form, `${holds} <DraftAuthorLock locked={x}>`]]), {})).toEqual([unseen]);
    expect(lockProblems(new Map([[form, `${holds} <DraftAuthorLock locked={x} onEdit={y}>`]]), {})).toEqual([]);
    expect(lockProblems(new Map(), { [form]: "gone" })).toEqual([`no longer holds a capture: ${form}`]);
  });
});

describe("RA-7968 client checker", () => {
  const ids = handledIds(registry) as string[];
  const report = (change: (tests: Array<{ title: string; status: string }>) => void = () => {}) => {
    const assertionResults = ids.map((id) => ({ title: `[${id}] works`, status: "passed" }));
    change(assertionResults);
    return { success: true, testResults: [{ name: "a.test.ts", status: "passed", assertionResults }] };
  };

  it("passes when every client has a passing test", () => {
    expect(clientProblems(ids, registry, report())).toEqual([]);
  });

  it.each(["skipped", "todo", "failed"])("fails on a %s test", (status) => {
    const changed = report((tests) => tests.push({ title: "extra", status }));
    expect(clientProblems(ids, registry, changed)).toEqual([`${status}: extra`]);
  });

  it("fails on a client with no test, one left out and one unknown", () => {
    const missing = report((tests) => tests.shift());
    expect(clientProblems(ids, registry, missing)).toEqual([`no passing test: ${ids[0]}`]);
    expect(clientProblems(ids.slice(1), registry, report())).toEqual([`not asked for: ${ids[0]}`]);
    expect(clientProblems([...ids, ids[0]], registry, report())).toEqual([
      `asked for twice: ${ids[0]}`,
    ]);
    expect(clientProblems([...ids, "made-up"], registry, report())).toEqual([
      "not in the register: made-up",
      "no passing test: made-up",
    ]);
  });

  it("fails when a test file could not run", () => {
    const broken = report();
    broken.success = false;
    broken.testResults[0].status = "failed";
    expect(clientProblems(ids, registry, broken)).toEqual([
      "the test run did not succeed",
      "failed: a.test.ts",
    ]);
  });
});
