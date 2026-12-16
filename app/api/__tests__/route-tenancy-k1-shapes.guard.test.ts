import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyRoute,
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
