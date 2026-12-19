/**
 * Server-side notification helper
 * Creates in-app notifications for users. All functions are non-blocking
 * and will never throw — they catch and log errors internally.
 */

import { prisma } from "@/lib/prisma";

type NotificationType = "INFO" | "SUCCESS" | "WARNING" | "ERROR";

interface CreateNotificationInput {
  userId: string;
  title: string;
  message: string;
  type?: NotificationType;
  link?: string;
  /** Fixed row id for a notice that must be written once. A repeat is a no-op. */
  onceId?: string;
}

/**
 * Create a single notification for a user.
 * Non-blocking — catches errors internally.
 */
export async function createNotification(
  input: CreateNotificationInput,
): Promise<void> {
  await tryCreateNotification(input);
}

/**
 * The same, for a caller that must know whether the notice exists. Never
 * throws: true when it was written now or before, false when it was not.
 */
export async function tryCreateNotification(
  input: CreateNotificationInput,
): Promise<boolean> {
  try {
    await prisma.notification.create({
      data: {
        ...(input.onceId ? { id: input.onceId } : {}),
        userId: input.userId,
        title: input.title,
        message: input.message,
        type: input.type || "INFO",
        link: input.link,
      },
    });
    return true;
  } catch (err) {
    if (input.onceId && (err as { code?: string } | null)?.code === "P2002") {
      return true; // already written
    }
    // Don't throw — notification creation should never break the primary operation
    console.error("[Notifications] Failed to create notification:", err);
    return false;
  }
}

export type BulkNotificationResult =
  | { ok: true; written: number }
  | { ok: false; error: unknown };

/**
 * RA-8516: create the same notification for multiple users and say what
 * happened, for a caller that must report the real outcome (the RA-8503
 * office notice). Never throws.
 */
export async function tryCreateNotificationForUsers(
  userIds: string[],
  notification: Omit<CreateNotificationInput, "userId" | "onceId">,
): Promise<BulkNotificationResult> {
  try {
    const created = await prisma.notification.createMany({
      data: userIds.map((userId) => ({
        userId,
        title: notification.title,
        message: notification.message,
        type: notification.type || "INFO",
        link: notification.link,
      })),
    });
    return { ok: true, written: created?.count ?? 0 };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * Create the same notification for multiple users.
 * Non-blocking — catches errors internally.
 */
export async function createNotificationForUsers(
  userIds: string[],
  notification: Omit<CreateNotificationInput, "userId" | "onceId">,
): Promise<void> {
  const result = await tryCreateNotificationForUsers(userIds, notification);
  if (!result.ok) {
    console.error(
      "[Notifications] Failed to create bulk notifications:",
      result.error,
    );
  }
}

// ── Pre-built notification factories ──

export function notifyTeamMemberJoined(
  adminUserId: string,
  memberName: string,
  role: string,
) {
  return createNotification({
    userId: adminUserId,
    title: "New Team Member",
    message: `${memberName} joined your team as ${role}`,
    type: "INFO",
    link: "/dashboard/team",
  });
}

export function notifyPaymentFailed(
  userId: string,
  amount: string,
  onceId: string,
) {
  return createNotification({
    userId,
    title: "Payment Failed",
    message: `Your payment of ${amount} could not be processed. Please update your payment method.`,
    type: "ERROR",
    link: "/dashboard/subscription",
    onceId,
  });
}

export function notifySubscriptionCancelled(
  userId: string,
  endedOn: string,
  onceId: string,
) {
  return createNotification({
    userId,
    title: "Subscription Ended",
    message: `Your subscription ended on ${endedOn}. You can resubscribe to regain access.`,
    type: "WARNING",
    link: "/dashboard/subscription",
    onceId,
  });
}

export function notifyWelcome(userId: string) {
  return createNotification({
    userId,
    title: "Welcome to RestoreAssist",
    message:
      "Get started by creating your first report or inviting your team members.",
    type: "INFO",
    link: "/dashboard/reports/new",
  });
}

export function notifyTrialExpiring(userId: string, daysLeft: number) {
  return createNotification({
    userId,
    title: "Trial Expiring Soon",
    message: `Your free trial expires in ${daysLeft} day${daysLeft !== 1 ? "s" : ""}. Subscribe to keep access.`,
    type: "WARNING",
    link: "/dashboard/subscription",
  });
}
