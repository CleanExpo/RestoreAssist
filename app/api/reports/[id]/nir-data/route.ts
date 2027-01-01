import { recordEdit } from "@/lib/reports/record-edit";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { uploadToCloudinary } from "@/lib/cloudinary";
import { apiError, fromException } from "@/lib/api-errors";
import { moneySafe } from "@/lib/auth/redact-money";
import { resolveReportReach } from "@/lib/auth/assert-tenancy";
import { ownRecords } from "@/lib/auth/own-records";
import {
  validateImageUpload,
  type ImageMediaType,
} from "@/lib/media/validate-image-upload";

const MAX_PHOTO_FILES = 20;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const ALLOWED_PHOTO_TYPES: readonly ImageMediaType[] = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
];

type StoredNirData = {
  moistureReadings: unknown[];
  affectedAreas: unknown[];
  scopeItems: unknown[];
  photos: any[];
};

/**
 * Parse Report.moistureReadings into the NIR shape. Unparseable text yields empty arrays; an older
 * bare array of readings (written by POST /api/reports) is kept as moistureReadings so a later
 * photo upload does not erase it.
 */
function parseStoredNirData(raw: string | null): StoredNirData {
  const empty: StoredNirData = {
    moistureReadings: [],
    affectedAreas: [],
    scopeItems: [],
    photos: [],
  };
  if (!raw) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (Array.isArray(parsed)) return { ...empty, moistureReadings: parsed };
  if (!parsed || typeof parsed !== "object") return empty;
  const stored = parsed as Record<string, unknown>;
  const asArray = (value: unknown) => (Array.isArray(value) ? value : []);
  return {
    moistureReadings: asArray(stored.moistureReadings),
    affectedAreas: asArray(stored.affectedAreas),
    scopeItems: asArray(stored.scopeItems),
    photos: asArray(stored.photos),
  };
}

// GET - Fetch NIR data from report
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const { id } = await params;

    // RA-7769 / D-023: reads follow the organisation read reach, as the list does. POST below stays creator-scoped.
    const reach = await resolveReportReach(session);
    if (!reach.ok) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: reach.reason,
        status: reach.status,
      });
    }
    const report = await prisma.report.findFirst({
      where: { AND: [{ id }, reach.data] },
    });

    if (!report) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Report not found",
        status: 404,
      });
    }

    // Parse NIR data from Report.moistureReadings JSON field
    let nirData = null;
    if (report.moistureReadings) {
      try {
        nirData = JSON.parse(report.moistureReadings);
      } catch {
        // Error parsing NIR data
      }
    }

    // RA-8494: the stored blob is client-written and may carry cost estimates
    // and priced scope items; a technician gets it without money.
    return NextResponse.json({
      success: true,
      nirData: (await moneySafe(session, nirData)) || {
        moistureReadings: [],
        affectedAreas: [],
        scopeItems: [],
        photos: [],
      },
    });
  } catch (error: any) {
    return fromException(request, error, { stage: "nir-data-get" });
  }
}

// POST - Save NIR inspection data to report
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const { id } = await params;

    // Verify report belongs to user — use session.user.id directly (no extra DB round-trip)
    const report = await prisma.report.findUnique({
      where: { id, ...(await ownRecords(session.user.id)) },
    });

    if (!report) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Report not found",
        status: 404,
      });
    }

    const formData = await request.formData();

    // Parse JSON data
    const moistureReadingsJson = formData.get("moistureReadings") as string;
    const affectedAreasJson = formData.get("affectedAreas") as string;
    const scopeItemsJson = formData.get("scopeItems") as string;

    // Parse + validate each JSON blob — guards against prototype pollution and DoS via unbounded arrays.
    // A field left out of the body stays undefined, so the stored value is kept rather than erased
    // (Tier3Questions posts photos only).
    let moistureReadings: unknown[] | undefined;
    let affectedAreas: unknown[] | undefined;
    let scopeItems: unknown[] | undefined;
    try {
      if (moistureReadingsJson) {
        const parsed = JSON.parse(moistureReadingsJson);
        if (!Array.isArray(parsed))
          throw new Error("moistureReadings must be an array");
        if (parsed.length > 500)
          throw new Error("moistureReadings exceeds 500 item limit");
        moistureReadings = parsed;
      }
      if (affectedAreasJson) {
        const parsed = JSON.parse(affectedAreasJson);
        if (!Array.isArray(parsed))
          throw new Error("affectedAreas must be an array");
        if (parsed.length > 100)
          throw new Error("affectedAreas exceeds 100 item limit");
        affectedAreas = parsed;
      }
      if (scopeItemsJson) {
        const parsed = JSON.parse(scopeItemsJson);
        if (!Array.isArray(parsed))
          throw new Error("scopeItems must be an array");
        if (parsed.length > 500)
          throw new Error("scopeItems exceeds 500 item limit");
        scopeItems = parsed;
      }
    } catch {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid JSON in form data",
        status: 400,
      });
    }

    const photoEntries = formData.getAll("photos");
    if (
      photoEntries.length > MAX_PHOTO_FILES ||
      photoEntries.some((entry) => !(entry instanceof File))
    ) {
      return apiError(request, {
        code: "VALIDATION",
        message: `A maximum of ${MAX_PHOTO_FILES} photo files is allowed`,
        status: 400,
      });
    }

    const photoFiles = photoEntries as File[];
    if (photoFiles.some((file) => file.size === 0)) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid photo file. Use JPEG, PNG, GIF, or WebP.",
        status: 400,
      });
    }

    if (photoFiles.some((file) => file.size > MAX_PHOTO_BYTES)) {
      return apiError(request, {
        code: "PAYLOAD_TOO_LARGE",
        message: "Each photo must be 10 MB or smaller",
        status: 413,
      });
    }

    const validatedPhotos: Array<{ file: File; buffer: Buffer }> = [];
    for (const photoFile of photoFiles) {
      const buffer = Buffer.from(await photoFile.arrayBuffer());
      const validation = validateImageUpload({
        declaredType: photoFile.type,
        sizeBytes: buffer.length,
        buffer,
        maxBytes: MAX_PHOTO_BYTES,
        allowedTypes: ALLOWED_PHOTO_TYPES,
      });

      if (!validation.ok) {
        return apiError(request, {
          code:
            validation.reason === "too-large"
              ? "PAYLOAD_TOO_LARGE"
              : "VALIDATION",
          message:
            validation.reason === "too-large"
              ? "Each photo must be 10 MB or smaller"
              : "Invalid photo file. Use JPEG, PNG, GIF, or WebP.",
          status: validation.reason === "too-large" ? 413 : 400,
        });
      }

      validatedPhotos.push({ file: photoFile, buffer });
    }

    const photoCategoriesJson = formData.get("photoCategories") as
      string | null;
    let photoCategories: Record<
      string,
      Array<{ fileName: string; description: string }>
    > = {};

    if (photoCategoriesJson) {
      try {
        photoCategories = JSON.parse(photoCategoriesJson);
      } catch {
        // Error parsing photoCategories
      }
    }

    const uploadedPhotos: Array<{
      url: string;
      thumbnailUrl?: string;
      location?: string;
      caption?: string;
      category?: string;
    }> = [];

    for (const { file: photoFile, buffer } of validatedPhotos) {
      try {
        // Get category for this photo
        let photoCategory: string | null = null;
        let photoDescription: string = "";

        // Try to get category from photoCategories JSON
        for (const [category, photos] of Object.entries(photoCategories)) {
          const photoInfo = photos.find((p) => p.fileName === photoFile.name);
          if (photoInfo) {
            photoCategory = category;
            photoDescription = photoInfo.description || "";
            break;
          }
        }

        // Fallback: try to get from formData directly
        if (!photoCategory) {
          const categoryFromForm = formData.get(
            `photoCategory_${photoFile.name}`,
          ) as string | null;
          if (categoryFromForm) {
            photoCategory = categoryFromForm;
          }
          const descFromForm = formData.get(
            `photoDescription_${photoFile.name}`,
          ) as string | null;
          if (descFromForm) {
            photoDescription = descFromForm;
          }
        }

        const uploadResult = await uploadToCloudinary(buffer, {
          folder: `reports/${id}/photos`,
        });

        // Ensure we have valid URLs
        if (!uploadResult.url) {
          throw new Error(
            `Failed to get URL from Cloudinary for ${photoFile.name}`,
          );
        }

        const photoData = {
          url: uploadResult.url,
          thumbnailUrl: uploadResult.thumbnailUrl || uploadResult.url,
          location: photoCategory || undefined,
          caption: photoDescription || photoFile.name,
          category: photoCategory || undefined,
        };

        uploadedPhotos.push(photoData);
      } catch {
        // Continue with other photos even if one fails
      }
    }

    // Read the stored NIR data so a partial post merges into it instead of overwriting it.
    const existingNirData = parseStoredNirData(report.moistureReadings);

    // Merge new photos with existing photos (avoid duplicates)
    const existingPhotoUrls = new Set(
      existingNirData.photos.map((p: any) => p?.url),
    );
    const newPhotos = uploadedPhotos.filter(
      (p) => !existingPhotoUrls.has(p.url),
    );
    const allPhotos = [...existingNirData.photos, ...newPhotos];

    // Save NIR data to report as JSON: fields the body sent replace the stored ones, the rest are kept.
    const nirData = {
      moistureReadings: moistureReadings ?? existingNirData.moistureReadings,
      affectedAreas: affectedAreas ?? existingNirData.affectedAreas,
      scopeItems: scopeItems ?? existingNirData.scopeItems,
      photos: allPhotos, // Include both existing and new photos
    };

    const nirDataJson = JSON.stringify(nirData);

    await prisma.report.update({
      where: { id, ...(await ownRecords(session.user.id)) },
      data: {
        moistureReadings: nirDataJson,
        ...(await recordEdit(session.user.id, report)),
      },
    });

    // Verify the data was saved correctly
    const savedReport = await prisma.report.findUnique({
      where: { id },
      select: { moistureReadings: true },
    });

    if (savedReport?.moistureReadings) {
      try {
        const _savedNirData = JSON.parse(savedReport.moistureReadings);
      } catch {
        // Error verifying saved data
      }
    }

    return NextResponse.json({
      success: true,
      nirData: {
        moistureReadings: nirData.moistureReadings.length,
        affectedAreas: nirData.affectedAreas.length,
        scopeItems: nirData.scopeItems.length,
        photos: allPhotos.length,
        photoUrls: allPhotos.map((p: any) => p.url), // Include URLs in response for debugging
      },
    });
  } catch (error: any) {
    return fromException(request, error, { stage: "nir-data-post" });
  }
}
