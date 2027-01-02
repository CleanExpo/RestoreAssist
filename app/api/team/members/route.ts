import { technicianSeatUsage } from "@/lib/billing/technician-seats";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { authOptions } from "@/lib/auth";
import { apiError, fromException } from "@/lib/api-errors";

function canViewTeam(role?: string | null) {
  // All authenticated users (ADMIN, MANAGER, USER/Technician) can view their team hierarchy
  return role === "ADMIN" || role === "MANAGER" || role === "USER";
}

export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id)
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });

    // CLAUDE.md rule 3: re-validate role from DB, not JWT claim
    const currentUser = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { organizationId: true, role: true },
    });

    if (!canViewTeam(currentUser?.role))
      return apiError(request, {
        code: "FORBIDDEN",
        message: "Forbidden",
        status: 403,
      });

    if (!currentUser?.organizationId) {
      // Backward compatible: no org yet means "team" is just the current account.
      const me = await prisma.user.findUnique({
        where: { id: session.user.id },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          managedById: true,
          createdAt: true,
        },
      });
      return NextResponse.json({ members: me ? [me] : [] });
    }

    // Build where clause based on user role
    let whereClause: any = { organizationId: currentUser.organizationId };

    // Managers can see all Technicians in the organization (for analytics filtering)
    // Note: For team management page, they can only manage their own Technicians
    // But for analytics, they can view all Technicians' analytics
    if (currentUser.role === "MANAGER") {
      whereClause = {
        organizationId: currentUser.organizationId,
        role: "USER", // Only Technicians (all Technicians in the organization)
      };
    }
    // Admins see all members (Managers and Technicians)
    // Technicians see all members (for hierarchy view)

    const members = await prisma.user.findMany({
      where: whereClause,
      orderBy: [{ role: "asc" }, { createdAt: "asc" }],
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        managedById: true,
        createdAt: true,
      },
      take: 500, // CLAUDE.md rule 4
    });

    // The owner's way to pay when technicians can't work, and why they can't.
    const seats =
      currentUser.role === "ADMIN"
        ? await technicianSeatUsage(prisma, currentUser.organizationId)
        : null;

    return NextResponse.json({
      members,
      seatPaymentDue: seats !== null && seats.locked !== null,
      seatLock: seats?.locked ?? null,
      // What the next seat order is for. The page sends it back to checkout.
      seatOrder: seats && { held: seats.purchased, used: seats.used, buy: seats.buy, buyForInvite: seats.buyForInvite },
    });
  } catch (err) {
    return fromException(request, err, { stage: "team-members-get" });
  }
}
