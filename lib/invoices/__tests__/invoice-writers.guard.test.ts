/**
 * Every place that changes what an invoice owes must close its stale Stripe
 * sessions (closeStaleCheckouts). This reads the source, so a new writer that
 * forgets fails here without anyone listing it.
 *
 * It proves the close is there, not that it runs. A server that stops after the
 * write never reaches it: left-open-checkouts.ts covers that, and is proven by
 * behaviour in stale-checkouts.test.ts.
 */
import { readFileSync, readdirSync } from "fs";
import { join, resolve } from "path";
import { describe, expect, it } from "vitest";
import { OUTSTANDING_STATUSES } from "@/lib/invoice-status";

const ROOT = resolve(__dirname, "../../..");
const WRITE = /\binvoice\s*\.\s*(update|updateMany|upsert|delete|deleteMany)\s*\(/g;
const RAW_WRITE = /(?:UPDATE|DELETE\s+FROM)\s+"Invoice"/i;
const NESTED_WRITE = /\binvoices?\s*:\s*\{\s*(?:update|updateMany|upsert|delete|deleteMany)\s*:/;
const AMOUNT = /\b(?:totalIncGST|amountPaid|amountDue|currency)\b\s*[:,}]/;
const STATUS = /\bstatus\b\s*(?::\s*(?:"(\w+)")?|(?=[,}]))/g;
/** `...(when ? { written out } : {})` can be read; any other spread cannot. */
const UNREADABLE_SPREAD = /\.\.\.(?!\s*\([^{]*\?\s*\{)/;
const CLOSE = /\bcloseStaleCheckouts\s*\(/;
const ANSWER = /return NextResponse\.json\(/;

/** Test fixtures: these routes answer 404 in production. */
const EXEMPT = /^app\/api\/test\//;

function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const path = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === "__tests__" || e.name === "__mocks__" ? [] : sources(path);
    return /\.tsx?$/.test(e.name) && !/\.test\./.test(e.name) ? [path] : [];
  });
}
const strip = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

/** The text of a call's arguments, from its opening bracket to the matching one. */
function argsAt(src: string, open: number): string {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "(") depth++;
    if (src[i] === ")" && --depth === 0) return src.slice(open, i + 1);
  }
  return src.slice(open);
}

/**
 * Whether written-out data can leave a session wrong: it touches an amount, or
 * sets a status that is not plainly one that still owes. Marking an invoice
 * sent or viewed changes neither what is owed nor whether it can be paid.
 */
function changesBalance(data: string): boolean {
  if (AMOUNT.test(data)) return true;
  return [...data.matchAll(STATUS)].some(
    ([, value]) => !(OUTSTANDING_STATUSES as readonly string[]).includes(value ?? ""),
  );
}

/** Writes that could change the balance and have no close. Data this cannot read counts as one that could. */
function unclosedWrites(source: string): { money: number; unclosed: string[] } {
  const src = strip(source);
  const unclosed: string[] = [];
  let money = 0;
  if (RAW_WRITE.test(src) || NESTED_WRITE.test(src)) {
    money++;
    if (!CLOSE.test(src)) unclosed.push("raw or nested write");
  }
  for (const part of src.split(/\n(?=(?:export\s+)?(?:async\s+)?(?:function|const)\s)/)) {
    for (const m of part.matchAll(WRITE)) {
      const open = m.index + m[0].length - 1;
      const args = argsAt(part, open);
      const isDelete = m[1].startsWith("delete");
      const data = args.slice(Math.max(0, args.search(/\bdata\b/)));
      const readable = /^data\s*:\s*\{/.test(data) && !UNREADABLE_SPREAD.test(data);
      // Account closure moves the records to the retention owner, nothing else.
      const ownerOnly = /^\(\s*reassignToRetentionOwner\s*\)$/.test(args);
      if (ownerOnly || (!isDelete && readable && !changesBalance(data))) continue;
      money++;
      // A delete takes the session records with it, so it closes first. Any
      // other write closes after it, before that branch answers.
      const rest = part.slice(open + args.length);
      const answer = rest.search(ANSWER);
      const where = isDelete ? part.slice(0, m.index) : answer < 0 ? rest : rest.slice(0, answer);
      if (!CLOSE.test(where)) unclosed.push(`${m[0]}${args.slice(1, 60).replace(/\s+/g, " ")}`);
    }
  }
  return { money, unclosed };
}

describe("every invoice writer closes stale checkout sessions", () => {
  const files = [...sources("app"), ...sources("lib")]
    .filter((f) => !EXEMPT.test(f))
    .map((file) => ({ file, ...unclosedWrites(readFileSync(join(ROOT, file), "utf8")) }))
    .filter((f) => f.money > 0);

  it("finds the writers it must find (positive control)", () => {
    expect(files.map((f) => f.file)).toEqual(
      expect.arrayContaining([
        "app/api/invoices/[id]/route.ts",
        "app/api/invoices/[id]/payments/route.ts",
        "app/api/cron/sync-xero-payments/route.ts",
        "lib/integrations/webhook-processor.ts",
        "lib/integrations/xero/webhook-processor.ts",
        "lib/invoices/reconcile-stripe-payment-intent.ts",
      ]),
    );
  });

  it("none of them skips it", () => {
    expect(files.flatMap((f) => f.unclosed.map((u) => `${f.file}: ${u}`))).toEqual([]);
  });

  it.each([
    [
      "a new cancel route",
      'export async function POST() {\n await prisma.invoice.update({ where: { id }, data: { status: "CANCELLED" } });\n return NextResponse.json({});\n}',
      1,
    ],
    ["data built elsewhere", "export async function POST() {\n await tx.invoice.update({ where: { id }, data });\n}", 1],
    [
      "a spread into the data",
      "export async function POST() {\n await tx.invoice.update({ where: { id }, data: { ...changes } });\n}",
      1,
    ],
    [
      "a close on the other branch only",
      "export async function PUT() {\n if (a) { await tx.invoice.update({ data: { amountDue } }); return NextResponse.json({}); }\n await tx.invoice.update({ data: { amountDue } }); await closeStaleCheckouts(id); return NextResponse.json({});\n}",
      1,
    ],
    [
      "a spread of a call",
      "export async function POST() {\n await tx.invoice.update({ where: { id }, data: { ...build() } });\n}",
      1,
    ],
    [
      "marked viewed",
      'export async function GET() {\n await db.invoice.updateMany({ where: { status: { in: ["PAID"] } }, data: { seen, ...(a ? { status: "VIEWED" } : {}) } });\n}',
      0,
    ],
    ["raw SQL", 'export async function run() {\n await db.run`UPDATE "Invoice" SET "status" = 1`;\n}', 1],
    [
      "a write that closes",
      "export async function POST() {\n await tx.invoice.update({ data: { amountDue } }); await closeStaleCheckouts(id);\n}",
      0,
    ],
    [
      "a PDF link only",
      "export async function POST() {\n await prisma.invoice.update({ where: { id }, data: { pdfUrl } });\n}",
      0,
    ],
  ])("control: %s", (_name, src, count) => {
    expect(unclosedWrites(src).unclosed).toHaveLength(count);
  });
});
