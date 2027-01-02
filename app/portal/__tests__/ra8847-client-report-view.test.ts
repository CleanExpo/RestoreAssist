/**
 * RA-8847 (founder approval 3 Dec 2026): a client who is emailed a report gets
 * a clean version. Findings, affected rooms, photos, the work to be done and
 * the price. Never technician notes, report instructions, access notes or a
 * raw data block.
 *
 * Every surface a client link can reach is driven here through its real entry
 * point, with the real legacy insurer token the emailed link carries. The
 * database double hands back every column whatever the query selected, so the
 * test proves the allow-list and not the query.
 *
 * Every value that must not reach a client starts with "ZQX".
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { inflateSync } from "zlib";
import { NextRequest } from "next/server";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { execFileSync } from "child_process";

const h = vi.hoisted(() => ({
  session: null as null | { user: { id: string } },
  user: null as null | Record<string, unknown>,
  report: null as null | Record<string, unknown>,
  scope: "INSURER" as "INSURER" | "OWNER_VIEW",
}));

vi.mock("next-auth", () => ({ getServerSession: async () => h.session }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  resolveReportFinancialReach: async () => ({
    ok: true,
    data: { userId: "u_mgr" },
  }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    report: {
      findUnique: async () => h.report,
      findFirst: async () => (h.report ? { id: "rep_1" } : null),
      findMany: async () => (h.report ? [h.report] : []),
    },
    // A token starting "stored-" is a live ReportShareAccess row of h.scope;
    // anything else falls through to the legacy HMAC insurer token.
    reportShareAccess: {
      findUnique: async ({ where }: { where: { token: string } }) =>
        where.token.startsWith("stored-")
          ? {
              id: "sa_1",
              reportId: where.token.endsWith("other") ? "rep_2" : "rep_1",
              scope: h.scope,
              revokedAt: null,
              expiresAt: new Date(Date.now() + 60_000),
            }
          : null,
      update: async () => ({}),
    },
    user: { findUnique: async () => h.user },
  },
}));
vi.mock("@/lib/portal/require-client-auth", () => ({
  requireClientAuth: async () => ({ ok: true, claims: { clientId: "cl_1" } }),
}));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: async () => null,
  getClientIp: () => "1.2.3.4",
}));
vi.mock("@/lib/storage/sign-stored-url", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/storage/sign-stored-url")>()),
  signStoredMediaUrl: async (u: string | null | undefined) => u,
}));

const HOST = "https://abc.supabase.co";
const PNG_1x1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const LEAK = /ZQX/;
const RAW_BLOCK =
  /restoration_inspection_report|technicianNotes|reportInstructions|accessNotes/;

function structuredReport() {
  return JSON.stringify({
    type: "restoration_inspection_report",
    ZQXrootUnknown: "ZQXroot",
    property: { accessNotes: "ZQXaccessJson", extra: "ZQXprop" },
    incident: { waterCategory: "2", extra: "ZQXincident" },
    affectedAreas: [
      { name: "Lounge", description: "ZQXareaDesc", extra: "ZQXarea" },
    ],
    classification: { category: "2", class: "3", justification: "ZQXclassWhy" },
    scopeItems: [
      {
        description: "Remove wet carpet",
        quantity: 12,
        unit: "m2",
        justification: "ZQXjustify",
        extra: "ZQXscope",
      },
    ],
    costEstimates: [
      {
        description: "Carpet removal",
        quantity: 12,
        unit: "m2",
        rate: 10,
        total: 1234.5,
        rateNote: "ZQXrateNote",
        extra: "ZQXcost",
      },
    ],
    summary: { totalCost: 1234.5, extra: "ZQXsummary" },
    technicianNotes: "ZQXtechJson",
    reportInstructions: "ZQXinstructJson",
    clientContactDetails: "ZQXcontact",
    builderDeveloper: {
      companyName: "ZQXbuilderCo",
      contact: "ZQXbuilderContact",
      address: "ZQXbuilderAddress",
      phone: "ZQXbuilderPhone",
    },
    ownerManagement: {
      contactName: "ZQXownerName",
      phone: "ZQXownerPhone",
      email: "ZQXownerEmail",
    },
    signedAuthorityForms: [{ name: "ZQXform", description: "ZQXformDesc" }],
    contentsManifest: { note: "ZQXmanifest" },
    tier1: { T1_Q9: "ZQXtier1" },
    tier2: { T2_Q9: "ZQXtier2" },
    tier3: { T3_Q9: "ZQXtier3" },
  });
}

function reportRow(patch: Record<string, unknown> = {}) {
  return {
    id: "rep_1",
    userId: "u_mgr",
    title: "Water damage report",
    description: "ZQXdescription",
    status: "COMPLETED",
    reportNumber: "RPT-8847",
    clientName: "Casey Client",
    propertyAddress: "1 Example St",
    propertyPostcode: "4000",
    hazardType: "Water",
    inspectionDate: new Date("2026-11-30T00:00:00Z"),
    incidentDate: null,
    completionDate: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
    waterCategory: "2",
    waterClass: "3",
    sourceOfWater: "Burst flexi hose",
    affectedArea: 12,
    structureType: "House",
    buildingAge: 1998,
    technicianName: "Taylor Tech",
    technicianFieldReport: "ZQXtechColumn",
    reportInstructions: "ZQXinstructColumn",
    accessNotes: "ZQXaccessColumn",
    clientContactDetails: "ZQXcontactColumn",
    builderDeveloperCompanyName: "ZQXbuilderCoColumn",
    builderDeveloperContact: "ZQXbuilderContactColumn",
    builderDeveloperAddress: "ZQXbuilderAddressColumn",
    builderDeveloperPhone: "ZQXbuilderPhoneColumn",
    ownerManagementContactName: "ZQXownerNameColumn",
    ownerManagementPhone: "ZQXownerPhoneColumn",
    ownerManagementEmail: "ZQXownerEmailColumn",
    technicianReportAnalysis: "ZQXanalysis",
    tier1Responses: "ZQXtier1Column",
    aiSynopsis: "ZQXsynopsis",
    totalCost: 1234.5,
    scopeOfWorksDocument:
      "## Scope\nZQXscopeDoc\n  Justification: ZQXscopeDocWhy",
    scopeOfWorksData: null,
    costEstimationDocument: "ZQXcostDoc",
    detailedReport: structuredReport(),
    scopeAreas: JSON.stringify([
      {
        name: "Lounge",
        length: 4,
        width: 3,
        wetPercentage: 80,
        notes: "ZQXareaNotes",
      },
    ]),
    moistureReadings: null,
    psychrometricReadings: JSON.stringify([
      {
        location: "Lounge",
        temperature: 24,
        relativeHumidity: 70,
        notes: "ZQXpsychNotes",
      },
    ]),
    psychrometricAssessment: null,
    equipmentSelection: JSON.stringify([
      { type: "Air mover", location: "Lounge", notes: "ZQXequipNotes" },
    ]),
    reportOwnershipAcknowledgedAt: new Date("2026-12-01T00:00:00Z"),
    aiDraftGeneratedAt: null,
    aiDraftHumanEditedAt: null,
    approvals: [],
    client: {
      name: "Casey Client",
      email: "ZQXclient@client.test",
      phone: "ZQXclientPhone",
      company: "ZQXclientCo",
    },
    user: {
      name: "Morgan Manager",
      email: "office@firm.test",
      businessName: "Firm Restoration",
      businessAddress: "2 Firm Rd",
      businessABN: "11111111111",
      businessPhone: null,
      businessEmail: null,
      role: "ADMIN",
      organization: null,
    },
    inspection: {
      id: "insp_1",
      userId: "u_mgr",
      workspaceId: null,
      user: { organizationId: null },
      claimType: "WATER",
      mouldRemediationAssessment: null,
      stormDamageAssessment: null,
      roomObservations: [
        {
          roomLabel: "Lounge",
          kind: "ODOUR",
          basis: "OBSERVED",
          odourDescriptor: "ZQXodour",
          odourIntensity: 2,
          odourPattern: "CONSTANT",
          areaM2: null,
          surface: null,
          detail: "ZQXroomDetail",
          observedAt: new Date("2026-11-30T00:00:00Z"),
        },
      ],
      scopeItems: [
        {
          description: "Remove wet carpet",
          quantity: 12,
          unit: "m2",
          justification: "ZQXlineWhy",
          specification: "ZQXspec",
          isSelected: true,
        },
      ],
      moistureReadings: [
        {
          location: "Lounge wall",
          surfaceType: "plasterboard",
          moistureLevel: 28,
          unit: "%",
          depth: "surface",
          isBaseline: false,
          isMonitoringPoint: true,
          recordedAt: new Date("2026-11-30T00:00:00Z"),
          createdAt: new Date("2026-11-30T00:00:00Z"),
          notes: "ZQXreadingNotes",
        },
      ],
      claimSketches: [],
      photos: [
        {
          id: "ph_1",
          inspectionId: "insp_1",
          url: `${HOST}/storage/v1/object/public/evidence-optimised/u_mgr/insp_1/a.png`,
          thumbnailUrl: null,
          description: "ZQXcaption",
          location: "ZQXphotoLocation, gate code",
          roomType: "ZQXphotoRoom",
          mimeType: "image/png",
        },
      ],
      _count: { photos: 1, roomObservations: 1 },
    },
    ...patch,
  };
}

/** The strings drawn on the pages of a pdf-lib document. */
function drawnText(bytes: Uint8Array): string {
  const buf = Buffer.from(bytes);
  const out: string[] = [];
  let idx = buf.indexOf("stream");
  while (idx !== -1) {
    let start = idx + "stream".length;
    if (buf[start] === 0x0d) start++;
    if (buf[start] === 0x0a) start++;
    const end = buf.indexOf("endstream", start);
    if (end === -1) break;
    try {
      const content = inflateSync(buf.subarray(start, end)).toString("latin1");
      for (const m of content.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) {
        out.push(Buffer.from(m[1], "hex").toString("latin1"));
      }
    } catch {
      /* not a Flate stream */
    }
    idx = buf.indexOf("stream", end + "endstream".length);
  }
  return out.join("\n");
}

let token = "";

beforeAll(async () => {
  process.env.PORTAL_SECRET = "test-only-placeholder";
  process.env.NEXT_PUBLIC_SUPABASE_URL = HOST;
  const { generateInsurerToken } = await import("@/lib/portal-token");
  token = generateInsurerToken("rep_1");
});

beforeEach(() => {
  h.session = null;
  h.user = null;
  h.report = reportRow();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(Buffer.from(PNG_1x1, "base64"))),
  );
});

async function insurerPage(t = token): Promise<string> {
  const { default: Page } = await import("@/app/portal/insurer/[token]/page");
  return renderToStaticMarkup(
    await Page({ params: Promise.resolve({ token: t }) }),
  );
}

async function viewPage(t = token): Promise<{ sent: string; markup: string }> {
  const { default: Page } = await import("@/app/reports/[id]/view/page");
  const el = (await Page({
    params: Promise.resolve({ id: "rep_1" }),
    searchParams: Promise.resolve({ token: t }),
  })) as unknown as { type: never; props: { report: unknown } };
  return {
    // Everything serialised to the browser, rendered or not.
    sent: JSON.stringify(el.props),
    markup: renderToStaticMarkup(createElement(el.type, el.props)),
  };
}

async function pdf(query: string): Promise<{ status: number; text: string }> {
  const { GET } = await import("@/app/api/reports/[id]/pdf/route");
  const res = await GET(
    new NextRequest(`http://localhost/api/reports/rep_1/pdf${query}`),
    {
      params: Promise.resolve({ id: "rep_1" }),
    },
  );
  if (res.status !== 200) return { status: res.status, text: "" };
  return {
    status: 200,
    text: drawnText(new Uint8Array(await res.arrayBuffer())),
  };
}

describe("RA-8847 the page behind the emailed link", () => {
  it("shows findings, rooms, photos, work and price", async () => {
    const html = await insurerPage();
    expect(html).toContain("Category 2");
    expect(html).toContain("Burst flexi hose");
    expect(html).toContain("Lounge");
    expect(html).toContain("Lounge wall");
    expect(html).toContain("data:image/png;base64,");
    expect(html).toContain("Remove wet carpet");
    expect(html).toContain("$1,234.50");
  });

  it("shows no note, instruction, access note, unknown field or raw block", async () => {
    const html = await insurerPage();
    expect(html).not.toMatch(LEAK);
    expect(html).not.toMatch(RAW_BLOCK);
  });

  it.each([
    [
      "a written narrative",
      "## Findings\nZQXprose: the technician noted the gate code.",
    ],
    ["broken JSON", '{"technicianNotes":"ZQXbroken"'],
    ["JSON of an unknown shape", '["ZQXarray"]'],
  ])("never prints %s from detailedReport", async (_name, detailedReport) => {
    h.report = reportRow({ detailedReport });
    const html = await insurerPage();
    expect(html).not.toMatch(LEAK);
    // The captured work and the report's price still reach the client.
    expect(html).toContain("Remove wet carpet");
    expect(html).toContain("$1,234.50");
  });

  it("a signed-in technician opening the link sees the work and no price", async () => {
    h.session = { user: { id: "u_tech" } };
    h.user = {
      role: "USER",
      organizationId: "org_1",
      organization: { ownerId: "u_mgr" },
    };
    const html = await insurerPage();
    expect(html).toContain("Remove wet carpet");
    expect(html).not.toContain("1,234.50");
    expect(html).not.toContain("1234.5");
  });
});

describe("RA-8847 the share-link view page, which the emailed token also opens", () => {
  it("sends the browser only the clean view", async () => {
    const { sent, markup } = await viewPage();
    expect(sent).not.toMatch(LEAK);
    expect(sent).not.toMatch(RAW_BLOCK);
    expect(markup).not.toMatch(LEAK);
    expect(markup).not.toMatch(/Access notes/);
    expect(markup).toContain("Lounge");
    expect(markup).toContain("Remove wet carpet");
    expect(markup).toContain("1,234.50");
  });
});

describe("RA-8847 Download PDF from a client link", () => {
  it("draws findings, rooms, work and price, and nothing off the list", async () => {
    const { status, text } = await pdf(`?token=${token}`);
    expect(status).toBe(200);
    expect(text).not.toMatch(LEAK);
    expect(text).not.toMatch(RAW_BLOCK);
    expect(text).toContain("Lounge");
    expect(text).toContain("Remove wet carpet");
    expect(text).toContain("$1,234.50");
  });

  it("draws no written narrative or scope document", async () => {
    h.report = reportRow({
      detailedReport: "## Findings\nZQXprose narrative.",
    });
    const { status, text } = await pdf(`?token=${token}`);
    expect(status).toBe(200);
    expect(text).not.toMatch(LEAK);
  });

  it("includes the photo", async () => {
    await pdf(`?token=${token}`);
    expect(
      vi
        .mocked(fetch)
        .mock.calls.map((c) => String(c[0]))
        .join(),
    ).toContain("insp_1/a.png");
  });

  it("control: the signed-in office PDF still carries the narrative", async () => {
    h.session = { user: { id: "u_mgr" } };
    h.user = {
      role: "ADMIN",
      organizationId: "org_1",
      organization: { ownerId: "u_mgr" },
    };
    h.report = reportRow({
      detailedReport: "## Findings\nZQXprose narrative.",
    });
    const { status, text } = await pdf("");
    expect(status).toBe(200);
    expect(text).toMatch(LEAK);
  });
});

describe.each([
  ["the emailed legacy insurer link", "INSURER", () => token],
  ["a stored insurer link", "INSURER", () => "stored-insurer"],
  ["the owner share link", "OWNER_VIEW", () => "stored-owner"],
] as const)("RA-8847 %s gets the clean view and the price", (_n, scope, t) => {
  beforeEach(() => {
    h.scope = scope;
  });

  it("on the insurer page", async () => {
    const html = await insurerPage(t());
    expect(html).not.toMatch(LEAK);
    expect(html).not.toMatch(RAW_BLOCK);
    if (scope === "OWNER_VIEW") {
      // Unchanged: the insurer page never accepted an owner link.
      expect(html).not.toContain("Remove wet carpet");
      return;
    }
    expect(html).toContain("$1,234.50");
    expect(html).toContain(`/api/reports/rep_1/pdf?token=${t()}`);
  });

  it("on the view page", async () => {
    const { sent, markup } = await viewPage(t());
    expect(sent).not.toMatch(LEAK);
    expect(markup).not.toMatch(LEAK);
    expect(markup).toContain("1,234.50");
  });

  it("in the downloaded PDF", async () => {
    const { status, text } = await pdf(`?token=${t()}`);
    expect(status).toBe(200);
    expect(text).not.toMatch(LEAK);
    expect(text).not.toMatch(RAW_BLOCK);
    expect(text).toContain("$1,234.50");
  });

  it("in the PDF even when a signed-in manager follows the link", async () => {
    h.session = { user: { id: "u_mgr" } };
    h.user = {
      role: "ADMIN",
      organizationId: "org_1",
      organization: { ownerId: "u_mgr" },
    };
    const { status, text } = await pdf(`?token=${t()}`);
    expect(status).toBe(200);
    expect(text).not.toMatch(LEAK);
  });
});

describe("RA-8847 the price block of the link PDF is readable", () => {
  /** The page content streams of a pdf-lib document, as text. */
  function streams(bytes: Uint8Array): string[] {
    const buf = Buffer.from(bytes);
    const out: string[] = [];
    let idx = buf.indexOf("stream");
    while (idx !== -1) {
      let start = idx + "stream".length;
      if (buf[start] === 0x0d) start++;
      if (buf[start] === 0x0a) start++;
      const end = buf.indexOf("endstream", start);
      if (end === -1) break;
      try {
        out.push(inflateSync(buf.subarray(start, end)).toString("latin1"));
      } catch {
        /* not a Flate stream */
      }
      idx = buf.indexOf("stream", end + "endstream".length);
    }
    return out;
  }

  const hex = (s: string) =>
    Buffer.from(s, "latin1").toString("hex").toUpperCase();

  /** The page that has the total's label, and where the rule above it sits. */
  function totalBlock(bytes: Uint8Array) {
    const label = `<${hex("Estimated Total:")}> Tj`;
    const found = streams(bytes).filter((page) => page.includes(label));
    expect(found).toHaveLength(1);
    const before = found[0].slice(0, found[0].indexOf(label));
    const textY = Number(
      [...before.matchAll(/1 0 0 1 [\d.]+ ([\d.]+) Tm/g)].at(-1)?.[1],
    );
    const lineY = Number(
      [...before.matchAll(/[\d.]+ ([\d.]+) m\s+[\d.]+ \1 l/g)].at(-1)?.[1],
    );
    return { page: found[0], textY, lineY };
  }

  it("keeps the rule, the label and the figure on one page, wherever they start", async () => {
    const { generateIICRCReportPDF } =
      await import("@/lib/generate-iicrc-report-pdf");
    const wrong: number[] = [];
    for (let items = 0; items <= 90; items++) {
      const { page, textY, lineY } = totalBlock(
        await generateIICRCReportPDF({
          id: "rep_1",
          clientCopy: true,
          clientWork: {
            items: Array.from({ length: items }, (_, i) => ({
              description: `Work item ${i}`,
              quantity: null,
              unit: null,
            })),
            totalCost: 1234.5,
          },
        }),
      );
      // The label is 9 pt: the rule above it must clear the whole line of text.
      const clear = lineY - textY >= 9 && lineY - textY <= 40;
      if (!clear || !page.includes(`<${hex("$1,234.50")}> Tj`)) {
        wrong.push(items);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("separates a quantity from its work line", async () => {
    const { text } = await pdf(`?token=${token}`);
    expect(text).toContain("Remove wet carpet, 12 m2");
  });
});

/** The figure each client surface prints as the total, or null when it prints none. */
async function totalsShown(t = token) {
  const insurer = await insurerPage(t);
  const view = (await viewPage(t)).markup;
  const file = (await pdf(`?token=${t}`)).text;
  return {
    insurer:
      /Estimated total<\/span><span>([^<]*)<\/span>/.exec(insurer)?.[1] ?? null,
    view: /Estimated total<\/p><p[^>]*>([^<]*)<\/p>/.exec(view)?.[1] ?? null,
    pdf: /Estimated Total:\n([^\n]*)/.exec(file)?.[1] ?? null,
  };
}

const everywhere = (figure: string) => ({
  insurer: figure,
  view: figure,
  pdf: figure,
});

const withSummary = (summary: unknown) => {
  const block = JSON.parse(structuredReport());
  block.summary.totalCost = summary;
  return JSON.stringify(block);
};

// Pass rule ruled 3 December 2026: one total, no itemised price lines, and that
// total is the report's own to the cent on the three surfaces.
describe("RA-8847 a client link shows one total and no itemised price line", () => {
  const LINES = /Carpet removal|617\.25/;

  /** Lines that add up to the total: the shape that used to be shown. */
  function itemised() {
    const block = JSON.parse(structuredReport());
    block.costEstimates = [1, 2].map((n) => ({
      description: `Carpet removal ${n}`,
      quantity: 1,
      unit: "job",
      rate: 617.25,
      total: 617.25,
    }));
    h.report = reportRow({ detailedReport: JSON.stringify(block) });
  }

  it("on the insurer page, the view page, what the browser is sent and the PDF", async () => {
    itemised();
    expect(await insurerPage()).not.toMatch(LINES);
    const { sent, markup } = await viewPage();
    expect(sent).not.toMatch(LINES);
    expect(markup).not.toMatch(LINES);
    expect((await pdf(`?token=${token}`)).text).not.toMatch(LINES);
    expect(await totalsShown()).toEqual(everywhere("$1,234.50"));
  });

  it("the client view and the PDF data hold no line to show", async () => {
    itemised();
    const { toClientReportView, clientReportPdfData } =
      await import("@/lib/portal/client-report-view");
    const view = toClientReportView(h.report);
    expect(view).not.toHaveProperty("costEstimates");
    expect(Object.keys(clientReportPdfData(view).clientWork ?? {})).toEqual([
      "items",
      "totalCost",
    ]);
  });

  it.each([
    [1234.5, "$1,234.50"],
    [100.5, "$100.50"],
    [1235, "$1,235.00"],
    [1.005, "$1.01"],
    [1234.565, "$1,234.57"],
    [0.1 + 0.2, "$0.30"],
    [1.002, "$1.00"],
  ])("a recorded total of %s reads %s on all three", async (totalCost, figure) => {
    h.report = reportRow({ totalCost });
    expect(await totalsShown()).toEqual(everywhere(figure));
  });

  it.each([
    [1.005, "$1.01"],
    [5000, "$5,000.00"],
  ])(
    "with no recorded total, the structured total %s reads %s on all three",
    async (summary, figure) => {
      h.report = reportRow({
        totalCost: null,
        detailedReport: withSummary(summary),
      });
      expect(await totalsShown()).toEqual(everywhere(figure));
    },
  );

  it.each([
    ["zero, which does not bring an older figure back", 0, 1234.5],
    ["negative", -5, 1234.5],
    ["under half a cent", 0.004, 1234.5],
    ["absent everywhere", null, undefined],
    ["absent with an unusable summary", null, "x"],
    ["absent with a zero summary", null, 0],
  ])("a total that is %s reads To be confirmed", async (_n, totalCost, summary) => {
    h.report = reportRow({ totalCost, detailedReport: withSummary(summary) });
    expect(await totalsShown()).toEqual(everywhere("To be confirmed"));
  });

  it("says To be confirmed on all three when there is no work to list either", async () => {
    const row = reportRow({ totalCost: null, detailedReport: null });
    (row.inspection as Record<string, unknown>).scopeItems = [];
    h.report = row;
    expect(await totalsShown()).toEqual(everywhere("To be confirmed"));
  });

  it("claims no GST basis, which the stored total does not record", async () => {
    const { markup } = await viewPage();
    expect(markup).not.toMatch(/inc\. GST|Ex\. GST/i);
    expect(await insurerPage()).not.toMatch(/inc\. GST|excl?\. GST/i);
  });
});

describe("RA-8847 a signed-in technician following a link sees no price", () => {
  beforeEach(() => {
    h.session = { user: { id: "u_tech" } };
    h.user = {
      role: "USER",
      organizationId: "org_1",
      organization: { ownerId: "u_mgr" },
    };
  });

  it.each([[1234.5], [null]])(
    "on the view page, with a recorded total of %s",
    async (totalCost) => {
      h.report = reportRow({ totalCost, detailedReport: null });
      const { sent, markup } = await viewPage();
      expect(markup).toContain("Remove wet carpet");
      expect(sent).not.toMatch(/1234\.5/);
      expect(markup).not.toMatch(/1,234|Estimated total|To be confirmed/);
    },
  );

  it("and is refused the link PDF", async () => {
    expect((await pdf(`?token=${token}`)).status).toBe(403);
  });
});

describe("RA-8847 a link for another report", () => {
  it("control: is refused", async () => {
    expect((await pdf("?token=stored-other")).status).toBe(401);
  });

  it("is refused by the view page and the PDF, stored or emailed", async () => {
    const { generateInsurerToken } = await import("@/lib/portal-token");
    for (const other of ["stored-other", generateInsurerToken("rep_2")]) {
      await expect(viewPage(other)).rejects.toThrow("NOT_FOUND");
      expect((await pdf(`?token=${other}`)).status).toBe(401);
    }
  });
});

describe("RA-8847 the raw block as the real builder writes it", () => {
  it("never reaches the insurer page, the view page or the PDF", async () => {
    const { buildStructuredBasicReport } =
      await import("@/lib/reports/build-structured-report");
    const block = JSON.stringify(
      buildStructuredBasicReport({
        report: reportRow(),
        analysis: null,
        stateInfo: null,
      }),
    );
    // Control: the stored block really carries them, under the real keys.
    for (const canary of [
      "ZQXtechColumn",
      "ZQXinstructColumn",
      "ZQXcontactColumn",
      "ZQXbuilderCoColumn",
      "ZQXbuilderPhoneColumn",
      "ZQXownerNameColumn",
      "ZQXownerEmailColumn",
    ]) {
      expect(block).toContain(canary);
    }
    h.report = reportRow({ detailedReport: block });
    expect(await insurerPage()).not.toMatch(LEAK);
    const view = await viewPage();
    expect(view.sent).not.toMatch(LEAK);
    expect((await pdf(`?token=${token}`)).text).not.toMatch(LEAK);
  });
});

describe("RA-8847 the page behind a link does bounded work", () => {
  it("fetches no more than six photos and says how many are not shown", async () => {
    const row = reportRow();
    const inspection = row.inspection as Record<string, unknown>;
    const [first] = inspection.photos as Record<string, unknown>[];
    inspection.photos = Array.from({ length: 10 }, (_, i) => ({
      ...first,
      id: `ph_${i}`,
      url: `${HOST}/storage/v1/object/public/evidence-optimised/u_mgr/insp_1/${i}.png`,
    }));
    inspection._count = { photos: 10, roomObservations: 1 };
    h.report = row;
    const html = await insurerPage();
    expect(vi.mocked(fetch).mock.calls.length).toBe(6);
    expect(html).toMatch(/4 more photos are/);
  });

  it("does not print a temperature reading as a percentage", async () => {
    const row = reportRow();
    const inspection = row.inspection as Record<string, unknown>;
    const [first] = inspection.moistureReadings as Record<string, unknown>[];
    inspection.moistureReadings = [
      { ...first, moistureLevel: 31, unit: "CELSIUS" },
    ];
    h.report = row;
    const html = await insurerPage();
    expect(html).not.toContain("31%");
    expect(html).toContain("31 CELSIUS");
  });
});

describe("RA-8847 the one total, whatever the stored report holds", () => {
  const BAD = { toString: null, valueOf: null };
  const recorded = [null, 0, -5, 0.001, 1.005, 1234.5, "abc", BAD];
  const summaries = [undefined, null, 0, -1, 1234.5, 2.675, "x", BAD];

  it("is nothing, or above zero and a whole number of cents", async () => {
    const { toClientReportView } =
      await import("@/lib/portal/client-report-view");
    let shown = 0;
    for (const totalCost of recorded) {
      for (const summary of summaries) {
        const view = toClientReportView(
          reportRow({
            totalCost,
            detailedReport: JSON.stringify({
              type: "restoration_inspection_report",
              summary: { totalCost: summary },
              costEstimates: [{ description: "Carpet removal", total: BAD }],
            }),
          }),
        );
        const label = JSON.stringify({ totalCost, summary });
        if (view.totalCost === null) continue;
        shown++;
        expect(view.totalCost, label).toBeGreaterThan(0);
        expect(Number(view.totalCost.toFixed(2)), label).toBe(view.totalCost);
      }
    }
    // Control: totals do reach a client.
    expect(shown).toBeGreaterThan(0);
  });
});

describe("RA-8847 a malformed value in a stored report is dropped, not fatal", () => {
  /** An object that throws if anything turns it into text or a number. */
  const HOSTILE = { toString: null, valueOf: null };
  /** Every leaf replaced; the keys, and the structured block's type, are kept. */
  function poison(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(poison);
    if (value === null || typeof value !== "object") return HOSTILE;
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        k === "type" && v === "restoration_inspection_report" ? v : poison(v),
      ]),
    );
  }

  it("still draws the page, the view page and the PDF", async () => {
    const base = reportRow();
    const column = (v: unknown) =>
      JSON.stringify(poison(JSON.parse(v as string)));
    h.report = reportRow({
      detailedReport: column(base.detailedReport),
      scopeAreas: column(base.scopeAreas),
      psychrometricReadings: column(base.psychrometricReadings),
      equipmentSelection: column(base.equipmentSelection),
      scopeOfWorksData: JSON.stringify(
        poison({ lineItems: [{ description: "a", quantity: 1, unit: "m2" }] }),
      ),
      moistureReadings: JSON.stringify(
        poison([{ location: "a", value: 1, unit: "%", date: "2026-11-30" }]),
      ),
      psychrometricAssessment: JSON.stringify(
        poison({ readings: [{ temperature: 1 }] }),
      ),
    });
    expect(await insurerPage()).toContain("Remove wet carpet");
    expect((await viewPage()).markup).toContain("Remove wet carpet");
    const { status, text } = await pdf(`?token=${token}`);
    expect(status).toBe(200);
    expect(text).toContain("Remove wet carpet");
  });
});

describe("RA-8847 a reading is printed in its own unit, the same on page and PDF", () => {
  function withReading(unit: string | null) {
    const row = reportRow();
    const inspection = row.inspection as Record<string, unknown>;
    const [first] = inspection.moistureReadings as Record<string, unknown>[];
    inspection.moistureReadings = [{ ...first, moistureLevel: 31, unit }];
    h.report = row;
  }

  it("a point being dried is judged on the client copy, even when it was also marked as a reference", async () => {
    const row = reportRow();
    const inspection = row.inspection as Record<string, unknown>;
    const [first] = inspection.moistureReadings as Record<string, unknown>[];
    inspection.moistureReadings = [
      { ...first, moistureLevel: 40, unit: "PERCENT_MC", isBaseline: true, isMonitoringPoint: true },
    ];
    h.report = row;
    for (const out of [await insurerPage(), (await pdf(`?token=${token}`)).text]) {
      expect(out).toContain("ABOVE GOAL");
      expect(out).not.toContain("REFERENCE");
    }
    const { CLIENT_REPORT_SELECT } = await import("@/lib/portal/client-report-view");
    const asked = CLIENT_REPORT_SELECT.inspection.select.moistureReadings.select;
    expect(asked).toMatchObject({ isBaseline: true, isMonitoringPoint: true });
  });

  it("a withdrawn reading is never shown, and the scale it named still leaves the others unjudged (RA-9363)", async () => {
    const row = reportRow();
    const inspection = row.inspection as Record<string, unknown>;
    const [first] = inspection.moistureReadings as Record<string, unknown>[];
    inspection.moistureReadings = [
      { ...first, surfaceType: "timber", moistureLevel: 10.25, unit: null },
    ];
    // The withdrawn WME reading isn't loaded; only the count of readings that name a scale is.
    inspection._count = { ...(inspection._count as object), moistureReadings: 1 };
    h.report = row;
    for (const out of [await insurerPage(), (await pdf(`?token=${token}`)).text]) {
      expect(out).toContain("10.25%");
      expect(out).not.toMatch(/ABOVE GOAL|WITHIN GOAL|MONITORING/);
    }
  });

  it("a date that can't be read is left out of the PDF, as it is on the page", async () => {
    const row = reportRow({
      moistureReadings: JSON.stringify([
        { location: "Hall", material: "timber", moistureLevel: 15, date: "unknown" },
        { location: "Study", material: "timber", moistureLevel: 12, date: "2026-11-30" },
      ]),
    });
    (row.inspection as Record<string, unknown>).moistureReadings = [];
    h.report = row;
    const { text } = await pdf(`?token=${token}`);
    expect(text).toContain("Hall");
    expect(text).not.toContain("Invalid Date");
  });

  it("an older report's reference saved as text still sets the goal (RA-9363)", async () => {
    const row = reportRow({
      moistureReadings: JSON.stringify([
        { location: "Hall", material: "timber", value: 17, unit: "% MC" },
        { location: "Study", material: "timber", value: "11%", unit: "% MC", isBaseline: true },
        { location: "Shed", material: "timber", value: "ask Dave first", unit: "% MC" },
      ]),
    });
    (row.inspection as Record<string, unknown>).moistureReadings = [];
    h.report = row;
    for (const out of [await insurerPage(), (await pdf(`?token=${token}`)).text]) {
      expect(out).toContain("REFERENCE");
      expect(out).toContain("MONITORING");
      expect(out).not.toMatch(/ask Dave|Shed/);
      expect(out).not.toContain("WITHIN GOAL");
    }
  });

  it.each([
    ["withdrawn", { moistureLevel: 30, unit: "WME", invalidatedAt: "2026-12-02T00:00:00.000Z" }],
    ["with no figure", { moistureLevel: "ask Dave first", unit: "WME" }],
  ])("an older report's row left off the copy still says which scales were used: %s (RA-9363)", async (_, left) => {
    const row = reportRow({
      moistureReadings: JSON.stringify([
        { location: "Hall", material: "timber", moistureLevel: 15 },
        { location: "Study", material: "timber", ...left },
      ]),
    });
    (row.inspection as Record<string, unknown>).moistureReadings = [];
    h.report = row;
    for (const out of [await insurerPage(), (await pdf(`?token=${token}`)).text]) {
      expect(out).toContain("15%");
      expect(out).not.toMatch(/Study|ask Dave|ABOVE GOAL|WITHIN GOAL|MONITORING/);
    }
  });

  it.each([
    ["an unreadable reference", [{ location: "Hall", material: "timber", moistureLevel: "ask Dave", isBaseline: true }], true],
    ["a withdrawn reading", [{ location: "Hall", material: "timber", moistureLevel: 38, invalidatedAt: "2026-12-02" }], false],
    ["the office's first report", { moistureReadings: [{ location: "Hall", surfaceType: "carpet", moistureLevel: 38 }], affectedAreas: [] }, false],
    ["the monitoring form", [{ location: "Hall", material: "carpet", moistureContent: "38", targetLevel: "3" }], false],
  ])("an older copy of the readings never stands in for %s (RA-9363)", async (_, saved, referenceRecorded) => {
    const older = JSON.stringify({
      type: "restoration_inspection_report",
      moistureReadings: [{ location: "Old", material: "timber", moistureLevel: 11 }],
    });
    const { toClientReportView, clientReportPdfData } = await import("@/lib/portal/client-report-view");
    const table = (moistureReadings: unknown) => {
      const row = reportRow({ moistureReadings: JSON.stringify(moistureReadings), detailedReport: older });
      (row.inspection as Record<string, unknown>).moistureReadings = [];
      return clientReportPdfData(toClientReportView(row)).moistureTable;
    };
    expect(table(saved)).toMatchObject({ rows: [], referenceRecorded });
    expect(JSON.stringify(table(saved))).not.toContain("Dave");
    // With nothing saved since, the older copy is all there is.
    for (const nothing of [[], null, { moistureReadings: [], affectedAreas: [{ roomZoneId: "Hall" }] }]) {
      expect(table(nothing)?.rows.map((r) => r.location)).toEqual(["Old"]);
    }
  });

  it("the default material on the office form is held to the plasterboard value on both copies (RA-9363)", async () => {
    const row = reportRow({
      moistureReadings: JSON.stringify([{ location: "Hall", surfaceType: "Drywall", moistureLevel: 10, depth: "Surface" }]),
    });
    (row.inspection as Record<string, unknown>).moistureReadings = [];
    h.report = row;
    for (const out of [await insurerPage(), (await pdf(`?token=${token}`)).text]) {
      expect(out).toContain("ABOVE GOAL");
      expect(out).not.toContain("WITHIN GOAL");
    }
    // Only the PDF has a column for the goal.
    expect((await pdf(`?token=${token}`)).text).toContain("1.5%");
  });

  it("a WME reading with no WME reference shows its scale and no verdict", async () => {
    withReading("WME");
    for (const out of [await insurerPage(), (await pdf(`?token=${token}`)).text]) {
      expect(out).toContain("31% WME");
      expect(out).not.toMatch(/ABOVE GOAL|WITHIN GOAL|MONITORING/);
    }
  });

  it.each([[null], ["PERCENT_MC"]])(
    "moisture content (%s) is a percentage judged against a goal",
    async (unit) => {
      withReading(unit);
      for (const out of [
        await insurerPage(),
        (await pdf(`?token=${token}`)).text,
      ]) {
        expect(out).toContain("31%");
        expect(out).toContain("ABOVE GOAL");
      }
    },
  );

  it.each([
    ["WME", "—"],
    ["% MC", "ABOVE GOAL|WITHIN GOAL|MONITORING"],
  ])("a % MC reading is held to a reference on its own scale only (reference in %s)", async (scale, verdict) => {
    const row = reportRow();
    const inspection = row.inspection as Record<string, unknown>;
    const [first] = inspection.moistureReadings as Record<string, unknown>[];
    inspection.moistureReadings = [
      { ...first, moistureLevel: 22, unit: "% MC", isBaseline: false },
      { ...first, moistureLevel: 30, unit: scale, isBaseline: true, isMonitoringPoint: false },
    ];
    h.report = row;
    for (const out of [await insurerPage(), (await pdf(`?token=${token}`)).text]) {
      expect(out).toContain("22%");
      expect(/ABOVE GOAL|WITHIN GOAL|MONITORING/.test(out)).toBe(verdict !== "—");
    }
  });

  // A bare percent sign is not counted as moisture content by the shared rule
  // (lib/moisture/units.ts; RA-8855), so the client copy prints it and makes no
  // claim about it.
  it.each([
    ["%", "31%"],
    ["RH", "31 RH"],
    ["CELSIUS", "31 CELSIUS"],
  ])(
    "a %s reading prints in its own unit and is not judged",
    async (unit, printed) => {
      withReading(unit);
      for (const out of [
        await insurerPage(),
        (await pdf(`?token=${token}`)).text,
      ]) {
        expect(out).toContain(printed);
        if (unit !== "%") expect(out).not.toContain("31%");
        expect(out).not.toMatch(/ABOVE GOAL|WITHIN GOAL|MONITORING/);
        expect(out).not.toContain("Reading (%)");
      }
    },
  );
});

describe("RA-8847 the exits of the page behind a link", () => {
  it("shows the expired page when the report is gone", async () => {
    h.report = null;
    expect(await insurerPage()).not.toContain("Work to be Done");
  });

  it("draws no more than 4 MB of photos", async () => {
    const big = Buffer.alloc(1_500_000);
    Buffer.from(PNG_1x1, "base64").copy(big);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(big)),
    );
    const row = reportRow();
    const inspection = row.inspection as Record<string, unknown>;
    const [first] = inspection.photos as Record<string, unknown>[];
    inspection.photos = Array.from({ length: 4 }, (_, i) => ({
      ...first,
      id: `ph_${i}`,
    }));
    inspection._count = { photos: 4, roomObservations: 1 };
    h.report = row;
    const html = await insurerPage();
    expect(html.match(/data:image\/png/g)).toHaveLength(2);
    expect(html).toMatch(/2 more photos are/);
  });
});

describe("RA-8847 every reader of a report link builds from the one owner", () => {
  // The two definitions, and the dev-only experience page's helper, whose one
  // caller (app/dev/report-experience/[reportId]) passes a session and no token.
  const EXEMPT = new Set([
    "lib/portal-token.ts",
    "lib/report-share/access.ts",
    "lib/report-experience/authorise.ts",
  ]);
  const READS =
    "(verifyReportReaderToken|lookupReportShareAccess|verifyInsurerToken)[[:space:]]*[(]";

  /** git walks the tree: reading each file here outran the test timeout. */
  function filesMatching(args: string[]): string[] {
    return execFileSync(
      "git",
      ["grep", "--untracked", "-l", ...args, "--", "app", "lib", "components"],
      { encoding: "utf8" },
    )
      .split("\n")
      .filter((f) => /\.tsx?$/.test(f) && !/__tests__|\.test\./.test(f));
  }

  it("no surface reads a link token without the client view", () => {
    const readers = filesMatching(["-E", READS]).filter((f) => !EXEMPT.has(f));
    // Control: the search finds the three known surfaces.
    expect(readers).toEqual(
      expect.arrayContaining([
        "app/api/reports/[id]/pdf/route.ts",
        "app/portal/insurer/[token]/page.tsx",
        "app/reports/[id]/view/page.tsx",
      ]),
    );
    const owned = new Set(
      filesMatching(["-F", "lib/portal/client-report-view"]),
    );
    // RA-8773: the PDF route renders through the one report renderer, which
    // builds the client copy from the owner when told the caller came by a
    // link. Such a route counts as owned only if it imports that renderer and
    // tells it `clientCopy`; the renderer itself must import the owner.
    expect(owned.has("lib/reports/render-report-pdf.ts")).toBe(true);
    const viaRenderer = new Set(
      filesMatching(["-F", "lib/reports/render-report-pdf"]).filter((f) =>
        filesMatching(["-F", "clientCopy:"]).includes(f),
      ),
    );
    expect(
      readers.filter((f) => !owned.has(f) && !viaRenderer.has(f)),
    ).toEqual([]);
  }, 60_000);
});

describe("RA-8847 the signed-in client portal list", () => {
  it("returns no contractor description", async () => {
    const { GET } = await import("@/app/api/portal/reports/route");
    const res = await GET(
      new NextRequest("http://localhost/api/portal/reports"),
    );
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("1 Example St");
    expect(body).not.toMatch(LEAK);
  });

  it("reads every reading on a long job, so a late one can't push out the newest (RA-9362)", async () => {
    const { CLIENT_REPORT_SELECT } = await import("@/lib/portal/client-report-view");
    const readings = CLIENT_REPORT_SELECT.inspection.select.moistureReadings;
    expect(readings.take).toBe(5000);
    // RA-9363: withdrawn ones are never loaded, but the scale they named is counted.
    expect(readings.where).toEqual({ invalidatedAt: null });
    const { where } = CLIENT_REPORT_SELECT.inspection.select._count.select.moistureReadings;
    expect(where).not.toHaveProperty("invalidatedAt");
    const { meterScale } = await import("@/lib/moisture/units");
    for (const unit of where.unit.in) expect(meterScale(unit), unit).not.toBeNull();
  });
});
