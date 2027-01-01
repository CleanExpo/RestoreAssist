import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { assertInspectionAssignedWrite } from "@/lib/auth/assert-tenancy";
import { uploadToCloudinary } from "@/lib/cloudinary";
import { apiError, fromException } from "@/lib/api-errors";

/** Matches the evidence photo cap (app/api/inspections/[id]/evidence/route.ts). */
const MAX_FLOOR_PLAN_BYTES = 20 * 1024 * 1024;

// POST - Upload floor plan image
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

    // Validate inspection exists and belongs to user
    // D-028: the owner's reach, plus the technician assigned to the job.
    const tenancy = await assertInspectionAssignedWrite(session, id);
    if (!tenancy.ok) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }
    const inspection = await prisma.inspection.findFirst({
      where: tenancy.data.inspectionManyWhere,
      select: { id: true },
    });

    if (!inspection) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    const formData = await request.formData();
    const file = formData.get("file") as File;

    if (!file) {
      return apiError(request, {
        code: "VALIDATION",
        message: "File is required",
        status: 400,
      });
    }

    // Guard before arrayBuffer() — multipart bypasses Next.js body size
    // limits, so without this any size was read into server memory.
    if (file.size > MAX_FLOOR_PLAN_BYTES) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Floor plan too large — maximum 20 MB",
        status: 413,
      });
    }

    // Read bytes first so magic-byte check and upload share the same buffer.
    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // Magic-byte validation — prevents spoofed Content-Type header bypass.
    const isJpeg =
      buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    const isPng =
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47;
    const isGif =
      buffer[0] === 0x47 &&
      buffer[1] === 0x49 &&
      buffer[2] === 0x46 &&
      buffer[3] === 0x38;
    const isWebp =
      buffer[0] === 0x52 &&
      buffer[1] === 0x49 &&
      buffer[2] === 0x46 &&
      buffer[3] === 0x46 &&
      buffer[8] === 0x57 &&
      buffer[9] === 0x45 &&
      buffer[10] === 0x42 &&
      buffer[11] === 0x50;
    if (!isJpeg && !isPng && !isGif && !isWebp) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid file type. Only images are allowed.",
        status: 400,
      });
    }

    const uploadResult = await uploadToCloudinary(buffer, {
      folder: `inspections/${id}/floor-plans`,
      resource_type: "image",
    });

    if (!uploadResult.url) {
      return apiError(request, {
        code: "INTERNAL",
        message: "Failed to upload floor plan",
        status: 500,
      });
    }

    // Update inspection with floor plan URL
    await prisma.inspection.update({
      where: tenancy.data.inspectionWhere,
      data: {
        floorPlanImageUrl: uploadResult.url,
      },
    });

    // Create audit log
    await prisma.auditLog.create({
      data: {
        inspectionId: id,
        action: "Floor plan uploaded",
        entityType: "Inspection",
        entityId: id,
        userId: session.user.id,
        changes: JSON.stringify({
          floorPlanImageUrl: uploadResult.url,
        }),
      },
    });

    return NextResponse.json({ imageUrl: uploadResult.url }, { status: 200 });
  } catch (error) {
    return fromException(request, error, { stage: "upload" });
  }
}

// PUT - Update floor plan URL (for when URL is already known)
export async function PUT(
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

    // Validate inspection exists and belongs to user
    // D-028: the owner's reach, plus the technician assigned to the job.
    const tenancy = await assertInspectionAssignedWrite(session, id);
    if (!tenancy.ok) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }
    const inspection = await prisma.inspection.findFirst({
      where: tenancy.data.inspectionManyWhere,
      select: { id: true },
    });

    if (!inspection) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    const body = await request.json();
    const { imageUrl } = body;

    if (!imageUrl) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Image URL is required",
        status: 400,
      });
    }

    // RA-1339: reject non-https or non-Cloudinary URLs. Previously any
    // `javascript:` / `data:` / attacker-hosted URL landed in
    // floorPlanImageUrl and was rendered, giving stored XSS on view.
    try {
      const parsed = new URL(imageUrl);
      if (
        parsed.protocol !== "https:" ||
        parsed.hostname !== "res.cloudinary.com"
      ) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid image URL",
          status: 400,
        });
      }
    } catch {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid image URL",
        status: 400,
      });
    }

    // Update inspection with floor plan URL
    await prisma.inspection.update({
      where: tenancy.data.inspectionWhere,
      data: {
        floorPlanImageUrl: imageUrl,
      },
    });

    return NextResponse.json({ success: true }, { status: 200 });
  } catch (error) {
    return fromException(request, error, { stage: "update" });
  }
}
