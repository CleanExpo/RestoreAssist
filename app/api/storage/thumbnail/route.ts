/**
 * GET /api/storage/thumbnail?path=...
 * Redirects to a Cloudinary-transformed delivery URL for Media Library thumbs.
 * Only for a media asset that belongs to a business the caller is an active
 * member of. Anything else is a 404 (RA-8350).
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { apiError, fromException } from "@/lib/api-errors";
import { resolveMediaDeliveryUrl } from "@/lib/media/cloudinary-asset-url";
import { findOwnedStoragePath } from "@/lib/media/owned-media";

export async function GET(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }

  const path = request.nextUrl.searchParams.get("path");
  if (!path?.trim()) {
    return apiError(request, {
      code: "VALIDATION",
      message: "path query parameter is required",
      status: 422,
    });
  }

  try {
    const storagePath = await findOwnedStoragePath(session.user.id, path);
    if (!storagePath) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "File not found",
        status: 404,
      });
    }

    const url = resolveMediaDeliveryUrl(storagePath, {
      width: 480,
      height: 480,
      quality: "auto",
    });
    if (!url) {
      return apiError(request, {
        code: "VALIDATION",
        message:
          "This file cannot be opened: its stored address is not on the image host, or Cloudinary is not configured (set CLOUDINARY_CLOUD_NAME / CLOUDINARY_URL)",
        status: 422,
      });
    }

    return NextResponse.redirect(url, { status: 302 });
  } catch (err) {
    return fromException(request, err, { stage: "storage-thumbnail" });
  }
}
