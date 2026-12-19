import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { authOptions } from "@/lib/auth";
import { validateCsrf } from "@/lib/csrf";
import { apiError, fromException } from "@/lib/api-errors";
import {
  assertTechnicianSeatAvailable,
  TechnicianSeatLimitReached,
  TECHNICIAN_SEAT_REQUIRED_MESSAGE,
} from "@/lib/billing/technician-seats";

function canRemoveMember(role?: string) {
  return role === "ADMIN";
}

function canChangeRole(role?: string) {
  return role === "ADMIN";
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const csrfError = validateCsrf(request);
    if (csrfError) return csrfError;

    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const { id: memberId } = await params;

    // Prevent changing own role
    if (memberId === session.user.id) {
      return apiError(request, {
        code: "VALIDATION",
        message: "You cannot change your own role",
        status: 400,
      });
    }

    const body = await request.json();
    const { role } = body;

    // Only allow USER or MANAGER — not ADMIN/OWNER
    if (!["USER", "MANAGER"].includes(role)) {
      return apiError(request, {
        code: "VALIDATION",
        message:
          "Role must be USER or MANAGER. ADMIN and OWNER roles cannot be assigned here.",
        status: 400,
      });
    }

    // Re-verify role from DB — JWT role can be stale (CLAUDE.md rule 3)
    const currentUser = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { role: true, organizationId: true },
    });

    if (!canChangeRole(currentUser?.role)) {
      return apiError(request, {
        code: "FORBIDDEN",
        message: "Only Admins can change member roles",
        status: 403,
      });
    }

    if (!currentUser?.organizationId) {
      return apiError(request, {
        code: "VALIDATION",
        message: "You are not part of an organization",
        status: 400,
      });
    }

    // Get the member to update
    const memberToUpdate = await prisma.user.findUnique({
      where: { id: memberId },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        organizationId: true,
      },
    });

    if (!memberToUpdate) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Member not found",
        status: 404,
      });
    }

    // Verify the member is in the same organization
    if (memberToUpdate.organizationId !== currentUser.organizationId) {
      return apiError(request, {
        code: "FORBIDDEN",
        message: "Member is not in your organization",
        status: 403,
      });
    }

    // Update the role. J-09: switching someone to technician takes a seat.
    const organizationId = currentUser.organizationId;
    const updatedUser = await prisma.$transaction(async (tx) => {
      if (role === "USER" && memberToUpdate.role !== "USER") {
        await assertTechnicianSeatAvailable(tx, organizationId);
      }
      return tx.user.update({
        // RA-6800: re-assert same-org boundary atomically in the write.
        where: { id: memberId, organizationId },
        data: { role },
        select: {
          id: true,
          email: true,
          name: true,
          role: true,
          organizationId: true,
          createdAt: true,
        },
      });
    });

    return NextResponse.json({
      message: `${memberToUpdate.name || memberToUpdate.email}'s role has been updated to ${role}`,
      user: updatedUser,
    });
  } catch (error: any) {
    if (error instanceof TechnicianSeatLimitReached) {
      return apiError(request, {
        code: "PAYMENT_REQUIRED",
        message: TECHNICIAN_SEAT_REQUIRED_MESSAGE,
        status: 402,
      });
    }
    console.error("[TEAM] Error changing member role:", error);
    return fromException(request, error, { stage: "change-role" });
  }
}

/** Upcoming visits unassigned in one removal; more than this is logged, not silently dropped. */
const MAX_VISITS_TO_REASSIGN = 500;

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const csrfError = validateCsrf(request);
    if (csrfError) return csrfError;

    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const { id: memberId } = await params;

    // Re-verify role from DB — JWT role can be stale (CLAUDE.md rule 3)
    const currentUser = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { role: true, organizationId: true },
    });

    if (!canRemoveMember(currentUser?.role)) {
      return apiError(request, {
        code: "FORBIDDEN",
        message: "Only Admins can remove team members",
        status: 403,
      });
    }

    if (!currentUser?.organizationId) {
      return apiError(request, {
        code: "VALIDATION",
        message: "You are not part of an organization",
        status: 400,
      });
    }

    // Get the member to remove
    const memberToRemove = await prisma.user.findUnique({
      where: { id: memberId },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        organizationId: true,
      },
    });

    if (!memberToRemove) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Member not found",
        status: 404,
      });
    }

    // Verify the member is in the same organization
    if (memberToRemove.organizationId !== currentUser.organizationId) {
      return apiError(request, {
        code: "FORBIDDEN",
        message: "Member is not in your organization",
        status: 403,
      });
    }

    // Prevent removing yourself
    if (memberToRemove.id === session.user.id) {
      return apiError(request, {
        code: "VALIDATION",
        message: "You cannot remove yourself",
        status: 400,
      });
    }

    // Prevent removing other Admins (only the owner can do that, but for now we'll prevent it)
    if (memberToRemove.role === "ADMIN") {
      return apiError(request, {
        code: "FORBIDDEN",
        message:
          "Cannot remove other Admin accounts. Only organization owners can manage Admins.",
        status: 403,
      });
    }

    // Remove member from organization (soft remove - set organizationId to null)
    // This allows the user account to remain but removes them from the team.
    //
    // Gap sweep 17/12/2026, item 7: their upcoming visits on this business's
    // jobs used to stay assigned to them, so nobody turned up. In the same
    // transaction, unassign them (never delete) and hand the list back so the
    // owner reassigns each one.
    const organizationId = currentUser.organizationId;
    const visitsNeedingReassignment = await prisma.$transaction(async (tx) => {
      await tx.user.update({
        // RA-6800: re-assert same-org boundary atomically in the write.
        where: { id: memberId, organizationId },
        data: {
          organizationId: null,
          managedById: null, // Also remove management relationship
          // RA-7893: the leave date and organisation tell an old job made in
          // this organisation apart from one the user makes after leaving.
          organizationLeftAt: new Date(),
          organizationLeftId: organizationId,
        },
      });
      const upcoming = await tx.jobAppointment.findMany({
        where: {
          assignedUserId: memberId,
          startsAt: { gte: new Date() },
          status: { in: ["SCHEDULED", "ACKNOWLEDGED"] },
          inspection: { user: { organizationId } },
        },
        select: { id: true, title: true, startsAt: true, inspectionId: true },
        orderBy: { startsAt: "asc" },
        take: MAX_VISITS_TO_REASSIGN,
      });
      if (upcoming.length === MAX_VISITS_TO_REASSIGN) {
        console.warn("[TEAM] remove-member: visit reassignment list truncated", {
          memberId,
          organizationId,
        });
      }
      if (upcoming.length > 0) {
        await tx.jobAppointment.updateMany({
          where: { id: { in: upcoming.map((a) => a.id) }, assignedUserId: memberId },
          data: { assignedUserId: null, acknowledgedAt: null },
        });
        // A toast disappears; the person who removed the member keeps a
        // notification until the visits are reassigned.
        const count = upcoming.length;
        await tx.notification.create({
          data: {
            userId: session.user.id,
            type: "WARNING",
            title: `${count} booked visit${count === 1 ? " needs" : "s need"} a technician`,
            message: `${memberToRemove.name || memberToRemove.email} was removed from the team. Their upcoming visits are now unassigned: ${upcoming
              .slice(0, 10)
              .map((a) => a.title)
              .join(", ")}${count > 10 ? ` and ${count - 10} more` : ""}.`,
            link: "/dashboard/inspections/schedule",
          },
        });
      }
      return upcoming;
    });

    const who = memberToRemove.name || memberToRemove.email;
    const n = visitsNeedingReassignment.length;
    const visitsNote =
      n === 0
        ? ""
        : ` ${n} booked visit${n === 1 ? " now needs" : "s now need"} a technician.`;

    return NextResponse.json({
      message: `${who} has been removed from the team.${visitsNote}`,
      removedMember: {
        id: memberToRemove.id,
        email: memberToRemove.email,
        name: memberToRemove.name,
        role: memberToRemove.role,
      },
      visitsNeedingReassignment,
    });
  } catch (error: any) {
    console.error("[TEAM] Error removing member:", error);
    return fromException(request, error, { stage: "remove-member" });
  }
}
