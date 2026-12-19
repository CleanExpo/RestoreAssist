import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  assertInspectionTenancy,
  resolveInspectionWrite,
} from "@/lib/auth/assert-tenancy";
import { apiError, fromException } from "@/lib/api-errors";
import { validateCsrf } from "@/lib/csrf";
import {getMeetTechnicianLink,NoJobBusinessError} from "@/lib/meet-technician/link";
export const dynamic = "force-dynamic";



export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const crossSite = validateCsrf(request);
    if (crossSite) return crossSite;
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Sign in required",
        status: 401,
      });
    }
    const { id } = await params;
    const tenancy = await assertInspectionTenancy(session, id);
    if (!tenancy.ok) {
      return apiError(request, {
        code: tenancy.status === 404 ? "NOT_FOUND" : "FORBIDDEN",
        message: tenancy.reason ?? "Forbidden",
        status: tenancy.status,
      });
    }

    const data=await getMeetTechnicianLink(id,{createdByUserId:session.user.id});
    return NextResponse.json({data},{status:201});
  } catch (e) {
    if (e instanceof NoJobBusinessError) {
      return apiError(request, {
        code: "CONFLICT",
        message:
          "We could not confirm which business owns this job. Check your business profile in Settings.",
        status: 409,
      });
    }
    return fromException(request, e);
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const crossSite = validateCsrf(request);
    if (crossSite) return crossSite;
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Sign in required",
        status: 401,
      });
    }
    const { id } = await params;
    const tenancy = await resolveInspectionWrite(session, id);
    if (!tenancy.ok) {
      return apiError(request, {
        code: tenancy.status === 404 ? "NOT_FOUND" : "FORBIDDEN",
        message: tenancy.reason ?? "Forbidden",
        status: tenancy.status,
      });
    }

    const res = await prisma.meetTechnicianLink.updateMany({
      where: {
        inspectionId: id,
        revokedAt: null,
        ...(tenancy.data.childInspectionFilter && {
          inspection: tenancy.data.childInspectionFilter,
        }),
      },
      data: { revokedAt: new Date() },
    });
    return NextResponse.json({ data: { revoked: res.count } });
  } catch (e) {
    return fromException(request, e);
  }
}
