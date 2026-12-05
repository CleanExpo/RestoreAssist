import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { assertInspectionReadable } from "@/lib/auth/assert-tenancy";
import { apiError, fromException } from "@/lib/api-errors";
import { getStorageProvider } from "@/lib/storage";
import {
  signStoredMediaUrl,
  toStorageLocator,
} from "@/lib/storage/sign-stored-url";
import { loadMediaOwner } from "@/lib/storage/media-owner";
import { SupabaseStorageProvider } from "@/lib/storage/supabase-provider";
import { BUCKET_ORIGINALS } from "@/lib/storage/types";

/**
 * List the client-portal evidence still awaiting staff review (client portal
 * Phase 2b-iii). Drives the staff "review client photos" panel so a technician
 * can SEE what the client sent before accepting it into the report via
 * POST /api/inspections/[id]/evidence/promote-client.
 *
 * Authed + tenancy-gated. Files are private originals (#45) — each is returned
 * with a short-lived signed view URL; signing failures degrade to a null URL
 * rather than failing the whole list.
 */

export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Sign in required",
        status: 401,
      });
    }
    const { id } = await params;
    // RA-7755: read-only, so the organisation read reach applies (a colleague's
    // job is visible to every member of the business).
    const tenancy = await assertInspectionReadable(session, id);
    if (!tenancy.ok) {
      return apiError(request, {
        code: tenancy.status === 404 ? "NOT_FOUND" : "FORBIDDEN",
        message: tenancy.reason ?? "Forbidden",
        status: tenancy.status,
      });
    }

    // ra-query-ok: unreviewed submissions for a single inspection; the staff
    // review panel must show every pending item, so bounding would hide work.
    const pending = await prisma.clientEvidenceSubmission.findMany({
      where: { inspectionId: id, reviewedAt: null },
      orderBy: { submittedAt: "asc" },
    });

    const workspaceId = tenancy.data.workspaceId ?? null;
    // RA-8929: a private file is signed only when it belongs to this job.
    const owner = await loadMediaOwner(id);
    const submissions = await Promise.all(
      pending.map(async (s) => {
        let viewUrl: string | null = null;
        if (s.fileUrl) {
          try {
            if (/^https?:\/\//i.test(s.fileUrl)) {
              // Cloudinary CDN URLs pass through; legacy Supabase private
              // URLs are re-signed by signStoredMediaUrl.
              viewUrl = (await signStoredMediaUrl(s.fileUrl, owner)) ?? null;
            } else {
              // Bare public_id / storage path — resolve via primary provider.
              const provider = await getStorageProvider(workspaceId);
              // getStorageProvider answers Cloudinary today, which builds a
              // public delivery URL and signs nothing. Should it answer the
              // Supabase provider, a bare path names a private original, so it
              // goes through the one signer and its binding check instead.
              if (provider instanceof SupabaseStorageProvider) {
                const signed = await signStoredMediaUrl(
                  toStorageLocator({ bucket: BUCKET_ORIGINALS, path: s.fileUrl }),
                  owner,
                );
                viewUrl =
                  signed && !signed.startsWith("storage://") ? signed : null;
              } else {
                viewUrl = await provider.getSignedUrl(s.fileUrl);
              }
            }
          } catch {
            viewUrl = null; // best-effort — don't fail the whole list
          }
        }
        return {
          id: s.id,
          description: s.description,
          fileName: s.fileName,
          fileMimeType: s.fileMimeType,
          fileSizeBytes: s.fileSizeBytes,
          submittedAt: s.submittedAt,
          viewUrl,
        };
      }),
    );

    return NextResponse.json({ data: { submissions } });
  } catch (e) {
    return fromException(request, e);
  }
}
