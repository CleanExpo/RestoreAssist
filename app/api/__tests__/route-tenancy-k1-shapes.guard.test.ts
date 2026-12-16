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

  it("K1-S7 catch reads data", () => {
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

  it("K1-CONTROL session with no data", () => {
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
    ["conditional spread", find(`{ ${owner}, ...(${c} ? { userId: ${q} } : {}) }`)],
    ["&& spread", find(`{ ${owner}, ...(${c} && { userId: ${q} }) }`)],
    ["inline spread", find(`{ ${owner}, ...{ userId: ${q} } }`)],
    ["const spread", find(`{ ${owner}, ...o }`, 'const o = { userId: "other" };')],
    ["undefined", find(`{ ${owner}, ...{ userId: undefined } }`)],
    ["computed key", find(`{ ${owner}, [k]: ${q} }`, key)],
    ["same-name key", find(`{ ${owner}, "userId": ${q} }`)],
    ["owner relation", find("{ user: { id: session.user.id }, ...{ user: {} } }")],
    ["AND", find(`{ AND: [{ ${owner} }], ...{ AND: [] } }`)],
    ["create spread", create(`{ ${owner}, ...{ userId: "other" } }`)],
    ["create computed key", create(`{ ${owner}, [k]: "other" }`, key)],
    ["create conditional", create(`{ ${owner}, ...(${c} ? { userId: ${q} } : {}) }`)],
    ["computed literal null", find(`{ ${owner}, ["userId"]: null }`)],
    ["nested spread", find(`{ ${owner}, ...{ ...{ userId: ${q} } } }`)],
    ["CONTROL where assignment", find("where", `const where = { ${owner} }; where.userId = ${q};`)],
    ["CONTROL data assignment", create("data", `const data = { ${owner} }; data.userId = ${q};`)],
    ["connect overwritten", create("{ user: { connect: { id: session.user.id }, ...{ connect: {} } } }")],
    ["CONTROL unseen spread after", find(`{ ${owner}, ...extra }`, unknown)],
    ["CONTROL one branch only", find(`{ ...(${c} ? { ${owner} } : {}) }`)],
    ["CONTROL && only", find(`{ status: "OPEN", ...(${c} && { ${owner} }) }`)],
  ])("K1-D1 %s", (_, source) => {
    expect(classify(source)).toBe("needs-review");
  });

  it("K1-D1 later assignments restore owner", () => {
    const setup = `const where = { userId: "other" }; where.userId = ${q}; where.userId = session.user.id;`;
    expect(classify(find("where", setup))).toBe("scoped");
  });

  it.each([
    ["both branches keep owner", find(`{ ${owner}, ...(${c} ? { ${owner} } : {}) }`)],
    ["cost-libraries search", gated(`return prisma.costItem.findMany({ where: {
      library: { ${owner} }, ...(${c} ? { category: ${c} } : {}), description: { contains: "x" }
    } });`)],
    ["xero sync-status", find(`{ ${owner}, ...(${c} ? { state: ${c} } : {}), ...(${q} ? { entityType: ${q} } : {}) }`)],
    ["live-teacher session", create(`{ ${owner}, deviceOs: "ios", ...(${c} !== null && { title: ${c} }) }`)],
    ["inspection accept", find(`{ id: "r1", ${owner}, ...({ status: "OPEN" } as any) }`)],
    ["const non-owner", find(`{ ${owner}, ...o }`, 'const o = { status: "OPEN" };')],
    ["unseen spread before", find(`{ ...extra, ${owner} }`, unknown)],
    ["computed before", find(`{ [k]: "x", ${owner} }`, 'const k = "status";')],
    ["spread restores owner", find(`{ userId: "other", ...{ ${owner} } }`)],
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
    ["repeated local name", adminRoute(`function other() { ${load} } function load() { return []; }`, caught)],
    ["stored instance", adminRoute("class Repo { read() { return prisma.report.findMany({}); } } const repo = new Repo();",
      guardedTry("return repo.other();"))],
    ["catch declaration", adminRoute(load, caught)],
    ["finally arrow", adminRoute("const wipe = async () => prisma.report.deleteMany({});", cleanup)],
    ["two levels", adminRoute(`${load} async function outer() { return load(); }`, guardedTry("return Response.json(await outer());"))],
    ["callback", adminRoute(load, guardedTry("return Response.json(await Promise.resolve().then(load));"))],
    ["before gate declaration", adminRoute(load, before)],
    ["before gate expression", adminRoute("const load = async function () { return prisma.report.findMany({}); };", before)],
    ["object method", adminRoute("const repo = { async load() { return prisma.report.findMany({}); } };",
      guardedTry("return Response.json(await repo.load());"))],
    ["class instance", adminRoute("class Repo { wipe() { return prisma.report.deleteMany({}); } }",
      guardedTry("return Response.json({});", "await new Repo().wipe();"))],
  ])("K1-D2 %s", (_, source) => {
    expect(FAILING_CLASSES).toContain(classify(source));
  });

  it.each([
    ["no data", adminRoute("function message(e: unknown) { return String(e); }", guardedTry("return Response.json({ error: message(e) });"))],
    ["imported", adminRoute("", guardedTry('return fromException(req, e, { stage: "x" });'))],
    ["after gate", adminRoute(load, `${gate} return Response.json(await load());`)],
    ["recursive", adminRoute("function again(n: number): number { return n > 0 ? again(n - 1) : 0; }",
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
    ["after local read", post(`await load(); ${blocked}`, `${imported} const load = () => prisma.report.findMany({});`)],
    ["unresolved re-export", post(blocked, `${imported} export { other as GET } from "./other";`)],
    ["string only", post(`const note = "process.env.ALLOW_TEST_HELPERS !== 'true' testHelpersBlocked()";`)],
    ["never called", post("", `${imported} function unused() { if (testHelpersBlocked()) return null; return 1; }`)],
    ["ignored result", post("testHelpersBlocked();")],
    ["GET only", post("", `${imported} ${get}`)],
    ["after data", post(`const r = await prisma.report.deleteMany({}); ${blocked}`)],
    ["local look-alike", post(blocked, "function testHelpersBlocked() { return false; }")],
    ["unused comparison", post(`const off = ${env};`)],
    ["negated", post(`if (!testHelpersBlocked()) ${stop}`)],
    ["under &&", post(`if (testHelpersBlocked() && Date.now() < 0) ${stop}`)],
    ["conditional return", post(`if (testHelpersBlocked()) { if (req.headers.get("x")) ${stop} }`)],
    ["nested block", post(`if (req.headers.get("x")) { ${blocked} }`)],
  ])("K1-D3 %s", (_, source) => {
    expect(classify(source, file)).not.toBe("test-helper");
  });

  it.each([
    ["aliased guard and export", `import { testHelpersBlocked as off } from "../../_helpers";
      const run = () => { if (off()) throw new Error(); return Response.json({}); }; export { run as POST };`],
    ["reversed comparison", `const run = function () {
      if ("true" != process.env["ALLOW_TEST_HELPERS"]) return null; return Response.json({});
    }; export const POST = run;`],
  ])("K1-D3 %s", (_, source) => {
    expect(classify(source, file)).toBe("test-helper");
  });

  it.each([
    ["imported call", post(blocked)],
    ["inline comparison", post(`if (${env}) { ${stop} }`, "")],
    ["comparison in ||", post(`if (${env} || process.env.VERCEL_ENV === "production") { ${stop} }`, "")],
    ["two handlers", post(blocked, `${imported} ${get}`)],
  ])("K1-D3 CONTROL %s", (_, source) => {
    expect(classify(source, file)).toBe("test-helper");
  });
});

describe("Route files", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ra9119-k1-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("K1-D4 six handler extensions only", () => {
    const want = ["ts", "tsx", "js", "jsx", "mjs", "cjs"].map((ext, i) => `app/api/r${i}/route.${ext}`);
    const ignore = ["__tests__/route.test.ts", "route.d.ts", "route.ts.bak", "routes.ts"];
    for (const file of [...want, ...ignore.map((name) => `app/api/${name}`)]) {
      const dest = path.join(root, file);
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, "export async function GET() { return new Response(null); }");
    }
    expect(listRouteFiles(root).sort()).toEqual(want);
  });

  it.each([
    ["backtick", "press ` to start", "", 'k: "`"'],
    ["comment opener", "a /* b", "const z = <i>*/</i>;", "z: String(z)"],
  ])("K1-D4 JSX %s", (_, tip, tail, field) => {
    const source = gated(`const tip = <p>${tip}</p>;
      const rows = await prisma.report.findMany({});
      ${tail} return Response.json({ rows, tip: String(tip), ${field} });`);
    expect(classify(source, "app/api/zz-jsx/route.tsx")).toBe("needs-review");
  });
});

it("K1-D5-finally reads after admin gate", () => {
  expect(classify(adminRoute("", guardedTry("return Response.json({});", "await prisma.report.findMany({});")))).toBe("needs-review");
});

const ok = "return Response.json({ ok: true });";
it.each([
  ["without data", ok],
  ["with data", 'return Response.json(await prisma.report.findMany({ where: { userId: "x" } }));'],
])("K1-D5-ignored %s", (_, body) => {
  expect(classify(handler(`const s = await getServerSession(); ${body}`))).toBe("no-gate");
});

it("K1-D5-dead unused session guard", () => {
  const unused = "async function unused() { const s = await getServerSession(); if (!s) return null; return 1; }";
  expect(classify(handler(ok, unused))).toBe("no-gate");
});
