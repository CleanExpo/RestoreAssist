/**
 * RA-8929: the shared media signer signs only an object that belongs to the
 * record the caller reads, and every helper that signs for a route passes
 * that record through.
 *
 * The signer and the binding rule are real; only the storage client is a
 * spy, so a refused object is proven never to reach `createSignedUrl`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ createSignedUrl: vi.fn() }));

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
const findUnique = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({ prisma: { inspection: { findUnique } } }));

import { signStoredMediaUrl } from "@/lib/storage/sign-stored-url";
import type { MediaOwner } from "@/lib/storage/media-binding";
import { loadMediaOwner } from "@/lib/storage/media-owner";
import { signEvidencePinUrls } from "@/app/api/inspections/[id]/sketches/[sketchId]/evidence-pins/sign-response";
import { signPackOutItemPhotos } from "@/lib/contents/pack-out-item-photos";
import { claimSketchesToFloors } from "@/lib/reports/claim-sketch-floors";
import {
  photoSourceFetchUrl,
  resolvePhotoSource,
} from "@/lib/reports/inspection-photos-to-images";

const JOB = "job_own";
const ORG = "org_own";
const OWNER: MediaOwner = { inspectionId: JOB };

const own = {
  evidence: `storage://evidence-optimised/${ORG}/${JOB}/a-compressed.jpg`,
  original: `storage://evidence-originals/${ORG}/${JOB}/a-original.jpg`,
  sketch: `storage://sketch-media/inspections/${JOB}/underlays/floor-0.png`,
  // Uploaded while the uploader was in another organisation (or by staff of
  // another organisation): the first folder is not the job owner's.
  formerOrgEvidence: `storage://evidence-optimised/org_former/${JOB}/a-compressed.jpg`,
  noOrgOriginal: `storage://evidence-originals/no-org/${JOB}/a-original.jpg`,
};
const foreign = {
  closeArchive:
    "storage://evidence-originals/closures/org_other/job_other/job-package.zip",
  handoverArchive:
    "storage://evidence-originals/handovers/org_other/job_other/handover-package.zip",
  ownArchive: `storage://evidence-originals/closures/${ORG}/${JOB}/job-package.zip`,
  otherJobEvidence: "storage://evidence-originals/org_other/job_other/b-original.jpg",
  otherJobSameOrg: `storage://evidence-optimised/${ORG}/job_other/b-compressed.jpg`,
  otherJobSketch: "storage://sketch-media/inspections/job_other/exports/floor-0.png",
  dotSegments: `storage://evidence-originals/${ORG}/${JOB}/../../org_other/job_other/x.jpg`,
  shortPath: `storage://evidence-originals/${ORG}/${JOB}`,
  jobIdFirst: `storage://evidence-originals/${JOB}/${ORG}/x.jpg`,
  sketchOutsideInspections: `storage://sketch-media/exports/${JOB}/floor-0.png`,
  jobIdPrefix: `storage://evidence-originals/${ORG}/${JOB}x/x.jpg`,
};

function signedPaths(): string[] {
  return m.createSignedUrl.mock.calls.map(([b, p]) => `${b}/${p}`);
}

beforeEach(() => {
  m.createSignedUrl.mockReset();
  m.createSignedUrl.mockImplementation(async (bucket: string, path: string) => ({
    data: { signedUrl: `https://signed.test/${bucket}/${path}` },
    error: null,
  }));
});

describe("RA-8929 signStoredMediaUrl binds to the owning job", () => {
  it.each(Object.entries(foreign))(
    "refuses %s and never asks storage to sign it",
    async (_name, url) => {
      await expect(signStoredMediaUrl(url, OWNER)).resolves.toBeNull();
      expect(m.createSignedUrl).not.toHaveBeenCalled();
    },
  );

  it.each(Object.entries(own))("signs the job's own %s", async (_name, url) => {
    const signed = await signStoredMediaUrl(url, OWNER);
    expect(signed).toMatch(/^https:\/\/signed\.test\//);
    expect(m.createSignedUrl).toHaveBeenCalledTimes(1);
  });

  it("refuses everything when no job is named", async () => {
    await expect(
      signStoredMediaUrl(own.sketch, { inspectionId: "" }),
    ).resolves.toBeNull();
    expect(m.createSignedUrl).not.toHaveBeenCalled();
  });

  it("refuses every bucket once the job can no longer be read back", async () => {
    findUnique.mockResolvedValueOnce(null);
    const gone = await loadMediaOwner(JOB);
    expect(gone.inspectionId).toBe("");
    await expect(signStoredMediaUrl(own.sketch, gone)).resolves.toBeNull();
    await expect(signStoredMediaUrl(own.evidence, gone)).resolves.toBeNull();
    expect(m.createSignedUrl).not.toHaveBeenCalled();
  });

  it("binds a job that still exists to its own id", async () => {
    findUnique.mockResolvedValueOnce({ id: JOB });
    await expect(loadMediaOwner(JOB)).resolves.toEqual({ inspectionId: JOB });
  });

  it("refuses a storage URL whose path cannot be decoded", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://project.supabase.test");
    const bad = `https://project.supabase.test/storage/v1/object/public/evidence-originals/${ORG}/${JOB}/%E0%A4%A.jpg`;
    await expect(signStoredMediaUrl(bad, OWNER)).resolves.toBeNull();
    expect(m.createSignedUrl).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it("binds a full Supabase URL the same way as a locator", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://project.supabase.test");
    const host = "https://project.supabase.test/storage/v1/object/sign";
    await expect(
      signStoredMediaUrl(
        `${host}/evidence-originals/closures/org_other/job_other/job-package.zip?token=old`,
        OWNER,
      ),
    ).resolves.toBeNull();
    await expect(
      signStoredMediaUrl(
        `${host}/evidence-optimised/${ORG}/${JOB}/a-compressed.jpg?token=old`,
        OWNER,
      ),
    ).resolves.toMatch(/^https:\/\/signed\.test\//);
    expect(signedPaths()).toEqual([`evidence-optimised/${ORG}/${JOB}/a-compressed.jpg`]);
    vi.unstubAllEnvs();
  });

  it("passes a non-storage address through unsigned, as before", async () => {
    const legacy = "https://res.cloudinary.example/x.jpg";
    await expect(signStoredMediaUrl(legacy, OWNER)).resolves.toBe(legacy);
    expect(m.createSignedUrl).not.toHaveBeenCalled();
  });
});

describe("RA-8929 helpers pass the owning job to the signer", () => {
  it("evidence pin media: another job's file is not signed", async () => {
    const pin = await signEvidencePinUrls(
      { fileUrl: foreign.closeArchive, thumbnailUrl: own.evidence },
      OWNER,
    );
    expect(pin.fileUrl).toBeNull();
    expect(pin.thumbnailUrl).toMatch(/^https:\/\/signed\.test\//);
    expect(signedPaths()).toEqual([`evidence-optimised/${ORG}/${JOB}/a-compressed.jpg`]);
  });

  it("pack-out item photos: another job's file is not signed", async () => {
    const item = await signPackOutItemPhotos(
      { beforePhotoUrl: foreign.otherJobSameOrg, afterPhotoUrl: own.evidence },
      OWNER,
    );
    expect(item.beforePhotoUrl).toBeNull();
    expect(item.afterPhotoUrl).toMatch(/^https:\/\/signed\.test\//);
    expect(signedPaths()).toEqual([`evidence-optimised/${ORG}/${JOB}/a-compressed.jpg`]);
  });

  it("report floor images: a render stored under another job is not signed or fetched", async () => {
    const fetchImpl = vi.fn();
    const floors = await claimSketchesToFloors(
      [
        {
          floorNumber: 0,
          floorLabel: "Ground",
          renderedPngUrl: `storage://sketch-media/inspections/job_other/exports/verified/floor-0-${"a".repeat(64)}.png`,
        },
      ],
      { inspectionId: JOB },
      fetchImpl as never,
    );
    expect(floors).toEqual([]);
    expect(m.createSignedUrl).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("report and export photos: the signer gets the job the source was bound to", async () => {
    const source = resolvePhotoSource(own.original, {
      inspectionId: JOB,
      
    });
    expect(source.kind).toBe("storage");
    if (source.kind !== "storage") return;
    await photoSourceFetchUrl(source);
    expect(signedPaths()).toEqual([`evidence-originals/${ORG}/${JOB}/a-original.jpg`]);

    expect(
      resolvePhotoSource(foreign.ownArchive, { inspectionId: JOB }),
    ).toEqual({ kind: "refused", reason: "foreign_path" });
  });
});
