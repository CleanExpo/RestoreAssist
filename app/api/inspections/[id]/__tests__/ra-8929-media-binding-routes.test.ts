/**
 * RA-8929: the read routes that sign stored media sign only objects that
 * belong to the job being read.
 *
 * The signer and the binding rule are real here; only the storage client is
 * a spy. A stored address that names another job's object (or an archive)
 * must answer null and must never reach `createSignedUrl`. The job's own
 * objects are still signed, so genuine media keeps loading.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const JOB = "job_own";
const ORG = "org_own";

const OWN_EVIDENCE = `storage://evidence-optimised/${ORG}/${JOB}/a-compressed.jpg`;
const OWN_SKETCH = `storage://sketch-media/inspections/${JOB}/underlays/floor-0.png`;
const FOREIGN_ARCHIVE =
  "storage://evidence-originals/closures/org_other/job_other/job-package.zip";
const FOREIGN_EVIDENCE =
  "storage://evidence-originals/org_other/job_other/b-original.jpg";
const FOREIGN_SKETCH =
  "storage://sketch-media/inspections/job_other/exports/floor-0.png";

const m = vi.hoisted(() => ({
  createSignedUrl: vi.fn(),
  claimSketchFindMany: vi.fn(),
  evidenceFindMany: vi.fn(),
  photoFindMany: vi.fn(),
  visitFindMany: vi.fn(),
  submissionFindMany: vi.fn(),
  getStorageProvider: vi.fn(),
}));

vi.mock("next-auth", () => ({
  getServerSession: vi.fn(async () => ({ user: { id: "user_1" } })),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => {
  const ok = async () => ({
    ok: true,
    data: { workspaceId: null, viaAssignment: false },
  });
  return {
    assertInspectionReadable: ok,
    assertInspectionAssignedWrite: ok,
    writeWithinInspectionScope: vi.fn(),
  };
});
vi.mock("@/lib/supabase-server", () => ({
  isSupabaseServerConfigured: () => true,
  getSupabaseServerClient: () => ({
    storage: {
      from: (bucket: string) => ({
        createSignedUrl: (path: string, ttl: number) =>
          m.createSignedUrl(bucket, path, ttl),
      }),
    },
  }),
}));
vi.mock("@/lib/storage", () => ({ getStorageProvider: m.getStorageProvider }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: {
      findUnique: vi.fn(async () => ({
        userId: "user_owner",
        workspaceId: null,
        user: { organizationId: ORG },
      })),
    },
    claimSketch: { findMany: m.claimSketchFindMany },
    evidenceItem: { findMany: m.evidenceFindMany },
    inspectionPhoto: { findMany: m.photoFindMany, findFirst: vi.fn() },
    siteVisit: { findMany: m.visitFindMany },
    clientEvidenceSubmission: { findMany: m.submissionFindMany },
  },
}));

const params = { params: Promise.resolve({ id: JOB }) };
const req = (path: string) =>
  new NextRequest(`http://localhost/api/inspections/${JOB}/${path}`);

function signedPaths(): string[] {
  return m.createSignedUrl.mock.calls.map(([b, p]) => `${b}/${p}`);
}

beforeEach(() => {
  vi.clearAllMocks();
  m.createSignedUrl.mockImplementation(async (bucket: string, path: string) => ({
    data: { signedUrl: `https://signed.test/${bucket}/${path}` },
    error: null,
  }));
});

describe("RA-8929 read routes sign only the job's own media", () => {
  it("sketch list: a saved underlay address naming an archive is not signed", async () => {
    m.claimSketchFindMany.mockResolvedValue([
      { id: "s1", backgroundImageUrl: FOREIGN_ARCHIVE, renderedPngUrl: FOREIGN_SKETCH },
      { id: "s2", backgroundImageUrl: OWN_SKETCH, renderedPngUrl: null },
    ]);
    const { GET } = await import("../sketches/route");
    const res = await GET(req("sketches"), params);
    expect(res.status).toBe(200);
    const { sketches } = await res.json();
    expect(sketches[0].backgroundImageUrl).toBeNull();
    expect(sketches[0].renderedPngUrl).toBeNull();
    expect(sketches[1].backgroundImageUrl).toContain("https://signed.test/");
    expect(signedPaths()).toEqual([
      `sketch-media/inspections/${JOB}/underlays/floor-0.png`,
    ]);
  });

  it("evidence list: another job's file is not signed", async () => {
    m.evidenceFindMany.mockResolvedValue([
      { id: "e1", fileUrl: FOREIGN_EVIDENCE, thumbnailUrl: FOREIGN_ARCHIVE },
      { id: "e2", fileUrl: OWN_EVIDENCE, thumbnailUrl: null },
    ]);
    const { GET } = await import("../evidence/route");
    const res = await GET(req("evidence"), params);
    expect(res.status).toBe(200);
    const { evidenceItems } = await res.json();
    expect(evidenceItems[0].fileUrl).toBeNull();
    expect(evidenceItems[0].thumbnailUrl).toBeNull();
    expect(evidenceItems[1].fileUrl).toContain("https://signed.test/");
    expect(signedPaths()).toEqual([`evidence-optimised/${ORG}/${JOB}/a-compressed.jpg`]);
  });

  it("photo list: another job's file is not signed", async () => {
    m.photoFindMany.mockResolvedValue([
      { id: "p1", url: FOREIGN_EVIDENCE, thumbnailUrl: FOREIGN_ARCHIVE },
      { id: "p2", url: OWN_EVIDENCE, thumbnailUrl: null },
    ]);
    const { GET } = await import("../photos/route");
    const res = await GET(req("photos"), params);
    expect(res.status).toBe(200);
    const { photos } = await res.json();
    expect(photos[0].url).toBeNull();
    expect(photos[0].thumbnailUrl).toBeNull();
    expect(photos[1].url).toContain("https://signed.test/");
    expect(signedPaths()).toEqual([`evidence-optimised/${ORG}/${JOB}/a-compressed.jpg`]);
  });

  it("visit list: a front photo naming another job's file is not signed", async () => {
    m.visitFindMany.mockResolvedValue([
      {
        id: "v1",
        visitNumber: 1,
        arrivedAt: null,
        departedAt: null,
        frontPhoto: { id: "p1", url: FOREIGN_ARCHIVE, thumbnailUrl: OWN_EVIDENCE },
      },
    ]);
    const { GET } = await import("../visits/route");
    const res = await GET(req("visits"), params);
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data[0].frontPhoto.url).toBeNull();
    expect(data[0].frontPhoto.thumbnailUrl).toContain("https://signed.test/");
    expect(signedPaths()).toEqual([`evidence-optimised/${ORG}/${JOB}/a-compressed.jpg`]);
  });

  it("client submissions: a stored address naming an archive is not signed", async () => {
    // Stored as full Supabase URLs (the http branch of the route).
    const host = "https://project.supabase.test/storage/v1/object/public";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://project.supabase.test";
    m.submissionFindMany.mockResolvedValue([
      {
        id: "c1",
        fileUrl: `${host}/evidence-originals/closures/org_other/job_other/job-package.zip`,
      },
      { id: "c2", fileUrl: `${host}/evidence-optimised/${ORG}/${JOB}/a-compressed.jpg` },
    ]);
    const { GET } = await import("../evidence/client-submissions/route");
    const res = await GET(req("evidence/client-submissions"), params);
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.submissions[0].viewUrl).toBeNull();
    expect(data.submissions[1].viewUrl).toContain("https://signed.test/");
    expect(signedPaths()).toEqual([`evidence-optimised/${ORG}/${JOB}/a-compressed.jpg`]);
  });

  it("client submissions: a bare path on the Supabase provider goes through the binding", async () => {
    const { SupabaseStorageProvider } = await import(
      "@/lib/storage/supabase-provider"
    );
    const provider = new SupabaseStorageProvider();
    const providerSign = vi.spyOn(provider, "getSignedUrl");
    m.getStorageProvider.mockResolvedValue(provider);
    m.submissionFindMany.mockResolvedValue([
      { id: "c1", fileUrl: "closures/org_other/job_other/job-package.zip" },
      { id: "c2", fileUrl: `${ORG}/${JOB}/c-original.jpg` },
    ]);
    const { GET } = await import("../evidence/client-submissions/route");
    const res = await GET(req("evidence/client-submissions"), params);
    const { data } = await res.json();
    expect(data.submissions[0].viewUrl).toBeNull();
    expect(data.submissions[1].viewUrl).toContain("https://signed.test/");
    expect(providerSign).not.toHaveBeenCalled();
    expect(signedPaths()).toEqual([`evidence-originals/${ORG}/${JOB}/c-original.jpg`]);
  });
});
