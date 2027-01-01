import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  FAILING_CLASSES,
  classifyRoute,
  listRouteFiles,
  modelDelegates,
  scanRoute,
} from "../../../scripts/lib/route-tenancy-inventory";
// Read through the namespace so this file still loads on a classifier that
// predates the constant; the pattern test then fails on its rule, not a crash.
import * as inventory from "../../../scripts/lib/route-tenancy-inventory";

const delegates = modelDelegates(
  readFileSync(path.resolve(__dirname, "../../../prisma/schema.prisma"), "utf8"),
);
const classify = (raw: string, file = "app/api/widgets/route.ts") =>
  classifyRoute({ file, raw, delegates, reviews: {} }).class;

function gated(body: string, imports = "") {
  return `import { getServerSession } from "next-auth";
    import { prisma } from "@/lib/prisma";
    import { NextResponse } from "next/server";
    import { authOptions } from "@/lib/auth";
    ${imports}
    export async function GET(req: Request) {
      const session = await getServerSession(authOptions);
      if (!session?.user?.id) return NextResponse.json({}, { status: 401 });
      ${body}
    }`;
}

const reachImport = `import { assertReportTenancy } from "@/lib/auth/assert-tenancy";`;
const reach = 'await assertReportTenancy(session, "r1")';
const adminImport = `import { verifyAdminFromDb } from "@/lib/admin-auth";`;
const admin = `const auth = await verifyAdminFromDb(session);
  if (auth.response) return auth.response;`;
const read = "return NextResponse.json(await prisma.report.findMany({}));";
const rawSql = "return NextResponse.json(await prisma.$queryRaw`SELECT 1`);";
const webhook = "app/api/webhooks/widgets/route.ts";

describe("RA-9119 K1 route classes", () => {
  it.each([
    ["query", "new URL(req.url).searchParams.get('id')", ""],
    ["literal", "'u'", ""],
    ["not", "{ not: session.user.id }", ""],
    ["in", "{ in: [session.user.id, 'u'] }", ""],
    ["null", "null", ""],
    ["undefined variable", "uid", "const uid = undefined;"],
    ["optional chain", "session.user?.id", ""],
    ["another row", "other.id", "const other = await prisma.report.findFirst({ where: { userId: session.user.id } });"],
  ])("K1-S1 %s", (_, value, setup) => {
    expect(classify(gated(`${setup}
      return NextResponse.json(await prisma.report.findMany({ where: { userId: ${value} } }));`))).toBe("needs-review");
  });

  it.each([
    ["assigned filter", "const where = {}; where.userId = 'u'; return prisma.report.findMany({ where });"],
    ["create", "return prisma.report.create({ data: { userId: 'u' } });"],
    ["assigned data", "const data = {}; data.userId = 'u'; return prisma.report.create({ data });"],
  ])("K1-S1 %s", (_, body) => {
    expect(classify(gated(body))).toBe("needs-review");
  });

  it.each([
    ["unused", `const allowed = ${reach}; ${read}`],
    ["ignored", `${reach}; ${read}`],
    ["other model", `${reach}; return NextResponse.json(await prisma.inspection.findMany({}));`],
  ])("K1-S2-LIMIT RA-9176 %s", (_, body) => {
    // Flip when RA-9176 requires the helper result to flow into the call.
    expect(classify(gated(body, reachImport))).toBe("reach-helper");
  });

  it("K1-S3 helper plus raw SQL", () => {
    expect(classify(gated(`${reach}; ${rawSql}`, reachImport))).toBe("needs-review");
  });

  it.each([
    ["destructured", "async ({ report }) => report.findMany({})"],
    ["renamed", "async ({ report: r }) => r.findMany({})"],
    ["non-literal ops", "ops"],
  ])("K1-S4 %s", (_, argument) => {
    expect(classify(gated(`return NextResponse.json(await prisma.$transaction(${argument}));`))).toBe("needs-review");
  });

  it.each([
    ["bind", "const q = prisma.$queryRaw.bind(prisma);"],
    ["destructured", "const { $queryRaw: q } = prisma;"],
  ])("K1-S5 %s", (_, setup) => {
    const source = gated(`${setup} return NextResponse.json(await q\`SELECT 1\`);`);
    expect(classify(source)).toBe("needs-review");
    expect(scanRoute(source, delegates).rawSql).toBe(true);
  });

  it.each([
    ["comment", "// getServerSession(authOptions)"],
    ["string", 'const message = "getServerSession(authOptions)";'],
    ["uncalled", "async function unused() { return getServerSession(authOptions); }"],
  ])("K1-S6 %s", (_, fake) => {
    expect(classify(`export async function GET() { ${fake}
      return Response.json({}); }`)).toBe("no-gate");
  });

  it("K1-S7 unawaited admin", () => {
    expect(classify(gated(`${admin.replace("await ", "")} ${read}`, adminImport))).toBe("needs-review");
  });

  it("K1-S7 catch reads data [rule:D7-catch-exits]", () => {
    expect(classify(gated(`try { ${admin} ${read} } catch { ${read} }`, adminImport))).toBe("needs-review");
  });

  it.each(["outboundEmailDelivery", "contentPost"])("K1-S8 %s", (model) => {
    expect(classify(gated(`return NextResponse.json(await prisma.${model}.findMany({}));`))).toBe("needs-review");
  });

  it("K1-ADMIN-RAW awaited admin outranks raw SQL", () => {
    const source = gated(`${admin} ${rawSql}`, adminImport);
    expect(classify(source)).toBe("admin");
    expect(scanRoute(source, delegates)).toMatchObject({ adminStrict: true, rawSql: true });
  });

  it("K1-CONTROL caller scope", () => {
    expect(classify(gated(`return NextResponse.json(await prisma.report.findMany({
      where: { userId: session.user.id } }));`))).toBe("scoped");
  });

  it("K1-CONTROL caller user row", () => {
    expect(classify(gated(`const user = await prisma.user.findUnique({ where: { id: session.user.id } });
      return prisma.report.findMany({ where: { organizationId: user.organizationId } });`))).toBe("scoped");
  });

  it("K1-CONTROL awaited admin", () => {
    expect(classify(gated(`${admin} ${read}`, adminImport))).toBe("admin");
  });

  it("K1-CONTROL helper result in where", () => {
    expect(classify(gated(`const allowed = ${reach};
      return NextResponse.json(await prisma.report.findMany({ where: { id: allowed.id } }));`, reachImport))).toBe("reach-helper");
  });

  it("K1-CONTROL literal transaction with caller scope", () => {
    expect(classify(gated(`return NextResponse.json(await prisma.$transaction([
      prisma.report.findMany({ where: { userId: session.user.id } })]));`))).toBe("scoped");
  });

  it("K1-CONTROL session with no data [rule:D6-data-clients]", () => {
    expect(classify(gated("return NextResponse.json({});"))).toBe("no-data");
  });

  it("K1-CONTROL signed webhook", () => {
    expect(classify(gated("return NextResponse.json(stripe.webhooks.constructEvent(body, sig, secret));"), webhook)).toBe("webhook");
  });

  it("K1-S8 unsigned webhook path", () => {
    expect(classify(gated(read), webhook)).toBe("needs-review");
  });
});

describe("Final owner values", () => {
  const q = 'new URL(req.url).searchParams.get("u")';
  const c = 'req.headers.get("x")';
  const owner = "userId: session.user.id";
  const find = (where: string, setup = "") =>
    gated(`${setup} return NextResponse.json(await prisma.report.findMany({ where: ${where} }));`);
  const create = (data: string, setup = "") =>
    gated(`${setup} return NextResponse.json(await prisma.report.create({ data: ${data} }));`);
  const key = 'const k = "userId";';
  const unknown = `const extra = JSON.parse(${q} ?? "{}");`;

  it.each([
    ["conditional spread [rule:D1-last-write]", find(`{ ${owner}, ...(${c} ? { userId: ${q} } : {}) }`)],
    ["&& spread [rule:D1-last-write]", find(`{ ${owner}, ...(${c} && { userId: ${q} }) }`)],
    ["inline spread [rule:D1-last-write]", find(`{ ${owner}, ...{ userId: ${q} } }`)],
    ["const spread [rule:D1-last-write]", find(`{ ${owner}, ...o }`, 'const o = { userId: "other" };')],
    ["undefined [rule:D1-last-write]", find(`{ ${owner}, ...{ userId: undefined } }`)],
    ["computed key [rule:D1-computed-key]", find(`{ ${owner}, [k]: ${q} }`, key)],
    ["same-name key [rule:D1-last-write]", find(`{ ${owner}, "userId": ${q} }`)],
    ["owner relation [rule:D1-last-write]", find("{ user: { id: session.user.id }, ...{ user: {} } }")],
    ["AND [rule:D1-last-write]", find(`{ AND: [{ ${owner} }], ...{ AND: [] } }`)],
    ["create spread [rule:D1-last-write]", create(`{ ${owner}, ...{ userId: "other" } }`)],
    ["create computed key [rule:D1-computed-key]", create(`{ ${owner}, [k]: "other" }`, key)],
    ["create conditional [rule:D1-last-write]", create(`{ ${owner}, ...(${c} ? { userId: ${q} } : {}) }`)],
    ["computed literal null [rule:D1-computed-key]", find(`{ ${owner}, ["userId"]: null }`)],
    ["nested spread [rule:D1-last-write]", find(`{ ${owner}, ...{ ...{ userId: ${q} } } }`)],
    ["CONTROL where assignment [rule:D1-last-write]", find("where", `const where = { ${owner} }; where.userId = ${q};`)],
    ["CONTROL data assignment [rule:D1-last-write]", create("data", `const data = { ${owner} }; data.userId = ${q};`)],
    ["connect overwritten [rule:D1-last-write]", create("{ user: { connect: { id: session.user.id }, ...{ connect: {} } } }")],
    ["CONTROL unseen spread after [rule:D1-unseen-spread]", find(`{ ${owner}, ...extra }`, unknown)],
    ["CONTROL one branch only [rule:D1-visible-spread]", find(`{ ...(${c} ? { ${owner} } : {}) }`)],
    ["CONTROL && only [rule:D1-visible-spread]", find(`{ status: "OPEN", ...(${c} && { ${owner} }) }`)],
  ])("K1-D1 %s", (_, source) => {
    expect(classify(source)).toBe("needs-review");
  });

  it("K1-D1 later assignments restore owner [rule:D1-last-write]", () => {
    const setup = `const where = { userId: "other" }; where.userId = ${q}; where.userId = session.user.id;`;
    expect(classify(find("where", setup))).toBe("scoped");
  });

  it.each([
    ["both branches keep owner [rule:D1-visible-spread]", find(`{ ${owner}, ...(${c} ? { ${owner} } : {}) }`)],
    ["cost-libraries search [rule:D1-visible-spread]", gated(`return prisma.costItem.findMany({ where: {
      library: { ${owner} }, ...(${c} ? { category: ${c} } : {}), description: { contains: "x" }
    } });`)],
    ["xero sync-status [rule:D1-visible-spread]", find(`{ ${owner}, ...(${c} ? { state: ${c} } : {}), ...(${q} ? { entityType: ${q} } : {}) }`)],
    ["live-teacher session [rule:D1-visible-spread]", create(`{ ${owner}, deviceOs: "ios", ...(${c} !== null && { title: ${c} }) }`)],
    ["inspection accept [rule:D1-visible-spread]", find(`{ id: "r1", ${owner}, ...({ status: "OPEN" } as any) }`)],
    ["const non-owner [rule:D1-visible-spread]", find(`{ ${owner}, ...o }`, 'const o = { status: "OPEN" };')],
    ["unseen spread before [rule:D1-unseen-spread]", find(`{ ...extra, ${owner} }`, unknown)],
    ["computed before [rule:D1-computed-key]", find(`{ [k]: "x", ${owner} }`, 'const k = "status";')],
    ["spread restores owner [rule:D1-last-write]", find(`{ userId: "other", ...{ ${owner} } }`)],
  ])("K1-D1 CONTROL %s", (_, source) => {
    expect(classify(source)).toBe("scoped");
  });
});

const handler = (body: string, pre = "") => `
  import { getServerSession } from "next-auth";
  import { prisma } from "@/lib/prisma";
  ${pre}
  export async function GET(req: Request) { ${body} }`;
const adminRoute = (pre: string, body: string) =>
  handler(body, `${adminImport} import { fromException } from "@/lib/api-errors"; ${pre}`);
const sessionGate = `const session = await getServerSession();
  if (!session) return Response.json({}, { status: 401 });`;
const gate = `${sessionGate} ${admin}`;
const guardedTry = (onError: string, cleanup = "") =>
  `try { ${gate} return Response.json({ ok: true }); } catch (e) { ${onError} }
  ${cleanup ? `finally { ${cleanup} }` : ""}`;

describe("Data reached from an admin handler", () => {
  const load = "async function load() { return prisma.report.findMany({}); }";
  const before = `${sessionGate} const d = await load(); ${admin} return Response.json(d);`;
  const caught = guardedTry("return Response.json(await load());");
  const cleanup = guardedTry("return Response.json({});", "await wipe();");

  it.each([
    ["repeated local name [rule:D2-local-functions]", adminRoute(`function other() { ${load} } function load() { return []; }`, caught)],
    ["stored instance [rule:D2-containers]", adminRoute("class Repo { read() { return prisma.report.findMany({}); } } const repo = new Repo();",
      guardedTry("return repo.other();"))],
    ["catch declaration [rule:D2-local-functions]", adminRoute(load, caught)],
    ["finally arrow [rule:D2-local-functions]", adminRoute("const wipe = async () => prisma.report.deleteMany({});", cleanup)],
    ["two levels [rule:D2-local-functions]", adminRoute(`${load} async function outer() { return load(); }`, guardedTry("return Response.json(await outer());"))],
    ["callback [rule:D2-local-functions]", adminRoute(load, guardedTry("return Response.json(await Promise.resolve().then(load));"))],
    ["before gate declaration [rule:D2-local-functions]", adminRoute(load, before)],
    ["before gate expression [rule:D2-local-functions]", adminRoute("const load = async function () { return prisma.report.findMany({}); };", before)],
    ["object method [rule:D2-containers]", adminRoute("const repo = { async load() { return prisma.report.findMany({}); } };",
      guardedTry("return Response.json(await repo.load());"))],
    ["class instance [rule:D2-containers]", adminRoute("class Repo { wipe() { return prisma.report.deleteMany({}); } }",
      guardedTry("return Response.json({});", "await new Repo().wipe();"))],
  ])("K1-D2 %s", (_, source) => {
    expect(FAILING_CLASSES).toContain(classify(source));
  });

  it.each([
    ["no data [rule:D2-local-functions]", adminRoute("function message(e: unknown) { return String(e); }", guardedTry("return Response.json({ error: message(e) });"))],
    ["imported [rule:D2-local-functions]", adminRoute("", guardedTry('return fromException(req, e, { stage: "x" });'))],
    ["after gate [rule:D2-local-functions]", adminRoute(load, `${gate} return Response.json(await load());`)],
    ["recursive [rule:D2-local-functions]", adminRoute("function again(n: number): number { return n > 0 ? again(n - 1) : 0; }",
      guardedTry("return Response.json({ n: again(3) });"))],
  ])("K1-D2 CONTROL %s", (_, source) => {
    expect(classify(source)).toBe("admin");
  });
});

describe("Test helper guards", () => {
  const file = "app/api/test/widget-seed/route.ts";
  const imported = 'import { testHelpersBlocked } from "../_helpers";';
  const stop = "return NextResponse.json({}, { status: 404 });";
  const blocked = `if (testHelpersBlocked()) ${stop}`;
  const env = 'process.env.ALLOW_TEST_HELPERS !== "true"';
  const get = `export async function GET() { ${blocked} return NextResponse.json({}); }`;
  const post = (body: string, pre = imported) => `
    import { NextResponse } from "next/server";
    import { prisma } from "@/lib/prisma";
    ${pre}
    export async function POST(req: Request) {
      ${body}
      return NextResponse.json(await prisma.report.deleteMany({}));
    }`;

  it.each([
    ["after local read [rule:D3-before-data]", post(`await load(); ${blocked}`, `${imported} const load = () => prisma.report.findMany({});`)],
    ["unresolved re-export [rule:D3-every-handler]", post(blocked, `${imported} export { other as GET } from "./other";`)],
    ["string only [rule:D3-guard-forms]", post(`const note = "process.env.ALLOW_TEST_HELPERS !== 'true' testHelpersBlocked()";`)],
    ["never called [rule:D3-guard-forms]", post("", `${imported} function unused() { if (testHelpersBlocked()) return null; return 1; }`)],
    ["ignored result [rule:D3-guard-forms]", post("testHelpersBlocked();")],
    ["GET only [rule:D3-every-handler]", post("", `${imported} ${get}`)],
    ["after data [rule:D3-before-data]", post(`const r = await prisma.report.deleteMany({}); ${blocked}`)],
    ["local look-alike [rule:D3-guard-forms]", post(blocked, "function testHelpersBlocked() { return false; }")],
    ["unused comparison [rule:D3-guard-forms]", post(`const off = ${env};`)],
    ["negated [rule:D3-polarity]", post(`if (!testHelpersBlocked()) ${stop}`)],
    ["under && [rule:D3-polarity]", post(`if (testHelpersBlocked() && Date.now() < 0) ${stop}`)],
    ["conditional return [rule:D7-test-blocked-clean]", post(`if (testHelpersBlocked()) { if (req.headers.get("x")) ${stop} }`)],
    ["nested block [rule:D3-before-data]", post(`if (req.headers.get("x")) { ${blocked} }`)],
  ])("K1-D3 %s", (_, source) => {
    expect(classify(source, file)).not.toBe("test-helper");
  });

  it.each([
    ["aliased guard and export [rule:D3-guard-forms]", `import { testHelpersBlocked as off } from "../../_helpers";
      const run = () => { if (off()) throw new Error(); return Response.json({}); }; export { run as POST };`],
    ["reversed comparison [rule:D3-guard-forms]", `const run = function () {
      if ("true" != process.env["ALLOW_TEST_HELPERS"]) return null; return Response.json({});
    }; export const POST = run;`],
  ])("K1-D3 %s", (_, source) => {
    expect(classify(source, file)).toBe("test-helper");
  });

  it.each([
    ["imported call [rule:D3-guard-forms]", post(blocked)],
    ["inline comparison [rule:D3-guard-forms]", post(`if (${env}) { ${stop} }`, "")],
    ["comparison in || [rule:D3-guard-forms]", post(`if (${env} || process.env.VERCEL_ENV === "production") { ${stop} }`, "")],
    ["two handlers [rule:D3-every-handler]", post(blocked, `${imported} ${get}`)],
  ])("K1-D3 CONTROL %s", (_, source) => {
    expect(classify(source, file)).toBe("test-helper");
  });

  it.each([
    ["blocked branch deletes before returning", `{ await prisma.report.deleteMany({}); ${stop} }`],
    ["blocked branch returns data", read],
    ["blocked branch then falls through, else exits", `{ if (process.env.CI) { console.warn("blocked"); } else { ${stop} } }`],
  ])("K1-D7 %s [rule:D7-test-blocked-clean]", (_, branch) => {
    expect(classify(post(`if (testHelpersBlocked()) ${branch}`), file)).not.toBe("test-helper");
  });

  it.each([
    ["blocked branch logs then returns", `{ console.warn("blocked"); ${stop} }`],
    ["blocked branch if/else both return", `{ if (process.env.CI) { ${stop} } else { return NextResponse.json({}, { status: 403 }); } }`],
  ])("K1-D7 CONTROL %s [rule:D7-test-blocked-clean]", (_, branch) => {
    expect(classify(post(`if (testHelpersBlocked()) ${branch}`), file)).toBe("test-helper");
  });

  it.each([
    ["=== guard [rule:D3-polarity]", 'process.env.ALLOW_TEST_HELPERS === "true"'],
    ["other flag [rule:D3-guard-forms]", 'process.env.OTHER_FLAG !== "true"'],
  ])("K1-D8 %s", (_, condition) => {
    expect(classify(post(`if (${condition}) ${stop}`, ""), file)).not.toBe("test-helper");
  });
});

describe("Route files", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ra9119-k1-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("K1-D4 six handler extensions only [rule:D4-extensions]", () => {
    const want = ["ts", "tsx", "js", "jsx", "mjs", "cjs"].map((ext, i) => `app/api/r${i}/route.${ext}`);
    const ignore = ["__tests__/route.test.ts", "route.d.ts", "route.ts.bak", "routes.ts",
      "text/route.txt", "markdown/route.md", "json/route.json"];
    for (const file of [...want, ...ignore.map((name) => `app/api/${name}`)]) {
      const dest = path.join(root, file);
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, "export async function GET() { return new Response(null); }");
    }
    expect(listRouteFiles(root).sort()).toEqual(want);
  });

  // RA-9119 verdict round 2: sampled suffixes let a seventh extension (.mts)
  // pass. The one pattern listRouteFiles uses is compared whole, as text.
  it("K1-D4 the route file pattern is exactly the six extensions [rule:D4-extensions]", () => {
    expect(inventory.ROUTE_FILE_PATTERN?.source).toBe("^route\\.(ts|tsx|js|jsx|mjs|cjs)$");
    expect(inventory.ROUTE_FILE_PATTERN?.flags).toBe("");
  });

  it.each([
    ["backtick", "press ` to start", "", 'k: "`"'],
    ["comment opener", "a /* b", "const z = <i>*/</i>;", "z: String(z)"],
  ])("K1-D4 JSX %s [rule:D4-script-kind]", (_, tip, tail, field) => {
    const source = gated(`const tip = <p>${tip}</p>;
      const rows = await prisma.report.findMany({});
      ${tail} return Response.json({ rows, tip: String(tip), ${field} });`);
    expect(classify(source, "app/api/zz-jsx/route.tsx")).toBe("needs-review");
  });
});

it("K1-D5-finally reads after admin gate [rule:D5-finally]", () => {
  expect(classify(adminRoute("", guardedTry("return Response.json({});", "await prisma.report.findMany({});")))).toBe("needs-review");
});

const ok = "return Response.json({ ok: true });";
it.each([
  ["without data", ok],
  ["with data", 'return Response.json(await prisma.report.findMany({ where: { userId: "x" } }));'],
])("K1-D5-ignored %s [rule:D5-gate-result]", (_, body) => {
  expect(classify(handler(`const s = await getServerSession(); ${body}`))).toBe("no-gate");
});

it("K1-D5-dead unused session guard [rule:D5-live-fn]", () => {
  const unused = "async function unused() { const s = await getServerSession(); if (!s) return null; return 1; }";
  expect(classify(handler(ok, unused))).toBe("no-gate");
});

describe("Modules loaded without a Prisma call", () => {
  const loader = 'import { createRequire } from "module";';
  const load = "const load = createRequire(import.meta.url);";

  it.each([
    ["supabase package", 'import { createClient } from "@supabase/supabase-js";'],
    ["supabase factory", 'import { supabase } from "@/lib/supabase";'],
    ["supabase server", 'import { createClient } from "@/lib/supabase-server";'],
    ["pg", 'import { Pool } from "pg";'],
    ["fs", 'import fs from "fs";'],
    ["@vercel/kv", 'import { kv } from "@vercel/kv";'],
    ["unknown package", 'import { load } from "acme-records";'],
    ["side effect", 'import "pg";'],
    ["import equals", 'import pg = require("pg");'],
    ["re-export", 'export { Pool } from "pg";'],
    ["mixed type and value", 'import { type Client, Pool } from "pg";'],
  ])("K1-D6 %s [rule:D6-data-clients]", (_, imports) => {
    expect(classify(gated(ok, imports))).toBe("needs-review");
  });

  it.each([
    ["dynamic import", 'await import("pg");', "", "pg"],
    ["createRequire", `${load} load("pg");`, loader, "pg"],
    ["require", 'require("pg");', "", "pg"],
    ["non-literal import", "await import(String(process.env.M));", "", "dynamic"],
  ])("K1-D6 %s [rule:D6-dynamic-loads]", (_, setup, imports, moduleName) => {
    const raw = gated(`${setup} ${ok}`, imports);
    const result = classifyRoute({ file: "app/api/widgets/route.ts", raw, delegates, reviews: {} });
    expect(result.class).toBe("needs-review");
    expect(result.unscoped).toMatchObject([{ call: `client:${moduleName}` }]);
  });

  it.each([
    ["lib delegation", 'import { listReports } from "@/lib/reports/list";', "return Response.json(await listReports(session.user.id));"],
    ["pure packages", 'import { z } from "zod"; import path from "path"; import { randomUUID } from "node:crypto";', ok],
    ["type-only supabase", 'import type { SupabaseClient } from "@supabase/supabase-js";', ok],
    ["all named imports type-only", 'import { type Client, type Pool } from "pg";', ok],
  ])("K1-D6 CONTROL %s [rule:D6-data-clients]", (_, imports, body) => {
    expect(classify(gated(body, imports))).toBe("no-data");
  });

  it("K1-D6 CONTROL createRequire loads pdf-parse [rule:D6-dynamic-loads]", () => {
    expect(classify(gated(`${load} load("pdf-parse"); ${ok}`, loader))).toBe("no-data");
  });
});

describe("Admin refusal paths", () => {
  const failure = 'return fromException(req, e, { stage: "x" });';
  const caught = (body: string) =>
    adminRoute("", `${sessionGate} try { ${admin} } catch (e) { ${body} } ${read}`);
  const refused = (branch: string) => adminRoute("", `${sessionGate}
    const auth = await verifyAdminFromDb(session);
    if (auth.response) ${branch}
    ${read}`);

  it.each([
    ["catch logs and falls through [rule:D7-catch-exits]", caught("console.error(e);")],
    ["empty catch [rule:D7-catch-exits]", caught("")],
    ["catch exits only under an if [rule:D7-catch-exits]", caught(`if (e) ${failure}`)],
    ["catch else falls through [rule:D7-catch-exits]", caught(`if (e) { ${failure} } else { console.error(e); }`)],
    // RA-9119 round-3 sweep: both branches must exit, not only the else.
    ["catch then falls through, else exits [rule:D7-catch-exits]", caught(`if (e) { console.error(e); } else { ${failure} }`)],
    ["then-branch deletes before returning [rule:D7-refusal-clean]", refused("{ await prisma.report.deleteMany({}); return auth.response; }")],
    ["then-branch returns data [rule:D7-refusal-clean]", refused("return Response.json(await prisma.report.findMany({}));")],
  ])("K1-D7 %s", (_, source) => {
    expect(FAILING_CLASSES).toContain(classify(source));
  });

  it.each([
    ["catch returns fromException [rule:D7-catch-exits]", caught(failure)],
    ["catch logs then rethrows [rule:D7-catch-exits]", caught("console.error(e); throw e;")],
    ["catch if/else both return [rule:D7-catch-exits]", caught(`if (e instanceof Error) { ${failure} } else { return Response.json({}, { status: 500 }); }`)],
    ["then-branch returns refusal [rule:D7-refusal-clean]", refused("return auth.response;")],
    ["then-branch logs then returns [rule:D7-refusal-clean]", refused('{ console.warn("refused"); return auth.response; }')],
  ])("K1-D7 CONTROL %s", (_, source) => {
    expect(classify(source)).toBe("admin");
  });
});

describe("Depth and create ownership", () => {
  const chain = (depth: number, last: string) => {
    const functions = Array.from({ length: depth }, (_, i) =>
      `function f${i}() { return ${i + 1 === depth ? last : `f${i + 1}()`}; }`);
    return adminRoute(functions.join("\n"), guardedTry("return Response.json({ v: f0() }, { status: 500 });"));
  };

  it("K1-D8 CONTROL 7-deep chain without data [rule:D2-depth-cap]", () => {
    expect(classify(chain(7, "1"))).toBe("admin");
  });

  it.each([
    ["without data", "1"],
    ["ending in data", "prisma.report.findMany({})"],
  ])("K1-D8 12-deep chain %s [rule:D2-depth-cap]", (_, last) => {
    expect(FAILING_CLASSES).toContain(classify(chain(12, last)));
  });

  it("K1-D8 owner only in select [rule:D1-create-data]", () => {
    expect(classify(gated('return prisma.report.create({ data: { title: "x" }, select: { userId: session.user.id } });'))).toBe("needs-review");
  });

  it("K1-D8 CONTROL owner in create data [rule:D1-create-data]", () => {
    expect(classify(gated('return prisma.report.create({ data: { title: "x", userId: session.user.id } });'))).toBe("scoped");
  });
});
