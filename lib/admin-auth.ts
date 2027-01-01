/**
 * Admin route authentication helpers.
 *
 * Problem: NextAuth JWT sessions cache `session.user.role` at sign-in time.
 * If an admin is demoted in the database, their existing session still carries
 * the old `role: "ADMIN"` value until the JWT expires (up to 30 days by default).
 *
 * Solution: After the JWT role check, do a lightweight secondary DB lookup to
 * confirm the role is still current. This adds ~1 DB round-trip per admin request
 * which is acceptable for infrequently-used admin routes.
 */

import { prisma } from "@/lib/prisma";
import { authOptions } from "@/lib/auth";
import { isAllowlistedPlatformSupportOperator } from "@/lib/auth/assert-tenancy";
import { getServerSession } from "next-auth";
import { notFound, redirect } from "next/navigation";
import { NextResponse } from "next/server";
import type { Session } from "next-auth";

export interface AdminAuthResult {
  /** Set when authentication is valid — contains the DB-verified user record */
  user?: {
    id: string;
    role: string;
    organizationId: string | null;
  };
  /** Set when authentication fails — return this response immediately */
  response?: NextResponse;
}

/**
 * Verify that the current session user is an ADMIN and that this role is still
 * current in the database (not a stale JWT claim).
 *
 * Returns `{ user }` on success or `{ response }` to return immediately on failure.
 *
 * Usage:
 * ```ts
 * const auth = await verifyAdminFromDb(session)
 * if (auth.response) return auth.response
 * const { user } = auth
 * ```
 */
export async function verifyAdminFromDb(
  session: Session | null,
): Promise<AdminAuthResult> {
  if (!session?.user?.id) {
    return {
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    };
  }

  // JWT role is a fast pre-check — avoids DB call for non-admin sessions
  if (session.user.role !== "ADMIN") {
    return {
      response: NextResponse.json({ error: "Forbidden" }, { status: 403 }),
    };
  }

  // Secondary DB lookup — re-validates the role is still current
  const dbUser = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { id: true, role: true, organizationId: true },
  });

  if (!dbUser || dbUser.role !== "ADMIN") {
    return {
      response: NextResponse.json({ error: "Forbidden" }, { status: 403 }),
    };
  }

  return {
    user: {
      id: dbUser.id,
      role: dbUser.role,
      organizationId: dbUser.organizationId,
    },
  };
}

/**
 * Server-page gate for admin UI segments.
 *
 * Prefer this over JWT-only checks in `page.tsx` / client layouts: demoted
 * admins with a stale session are redirected before any admin UI or Prisma
 * reads run. Shared by `/dashboard/admin/**`, governance and margot
 * layouts.
 */
export async function requireAdminPage(): Promise<{
  id: string;
  role: string;
  organizationId: string | null;
}> {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    redirect("/login");
  }

  const auth = await verifyAdminFromDb(session);
  if (!auth.user) {
    redirect("/dashboard");
  }

  return auth.user;
}

/**
 * Server-page gate for RestoreAssist staff surfaces (/dashboard/admin/**,
 * /dashboard/margot/**). Every self-registered business owner is ADMIN, so
 * after requireAdminPage() the caller must also be on the
 * PLATFORM_SUPPORT_USER_IDS allowlist; anyone else gets not-found. Strict
 * membership: unlike `isPlatformSupportOperator`, there is no development
 * fallback, so an unset allowlist refuses everyone in every environment.
 *
 * Call it from the segment layout AND from every server page in the segment:
 * layouts and pages render in parallel, so a layout check alone does not stop
 * a server page from rendering into the RSC payload. A client page cannot call
 * it, so it is gated by its server layout plus the platform-support check on
 * every API route it fetches.
 */
export async function requirePlatformSupportPage(): Promise<{
  id: string;
  role: string;
  organizationId: string | null;
}> {
  const user = await requireAdminPage();
  if (!(await isAllowlistedPlatformSupportOperator(user.id))) notFound();
  return user;
}

/**
 * Platform-owned admin data (revenue, platform totals, impersonation) is
 * RestoreAssist staff work. `role: "ADMIN"` is granted to every firm that
 * self-registers, so it is not sufficient. Operators must be on
 * `PLATFORM_SUPPORT_USER_IDS` — the same fail-closed allowlist
 * `isAllowlistedPlatformSupportOperator` owns. Missing or empty configuration
 * refuses everyone, including tenant ADMIN, in every environment: there is no
 * development fallback here (a dev-open ADMIN would reach staff-only data).
 *
 * The allowlist widens an ADMIN; it is not a role of its own and must not
 * promote a listed USER. Call after `verifyAdminFromDb`. This is the HTTP
 * wrapper RA-7594 / RA-7595 can reuse.
 */
export async function verifyPlatformSupportOperator(
  auth: AdminAuthResult,
): Promise<AdminAuthResult> {
  if (
    !auth.user ||
    auth.user.role !== "ADMIN" ||
    !(await isAllowlistedPlatformSupportOperator(auth.user.id))
  ) {
    return {
      response: NextResponse.json({ error: "Forbidden" }, { status: 403 }),
    };
  }

  return auth;
}

/**
 * Business-owner work on the caller's own organisation (pricing, setup).
 * `verifyAdminFromDb` alone means "owner of ANY business" (RA-7647); this also
 * proves the DB-verified ADMIN owns the organisation they belong to. Invites
 * only grant MANAGER/USER, so in a working tenant the ADMIN is the owner; an
 * ADMIN in an organisation someone else owns, or whose organisation row is
 * missing, is refused. An org-less ADMIN is their own tenant.
 */
export async function verifyTenantAdmin(
  session: Session | null,
): Promise<AdminAuthResult> {
  const auth = await verifyAdminFromDb(session);
  if (!auth.user) return auth;

  const { id, organizationId } = auth.user;
  if (typeof organizationId === "string" && organizationId.length > 0) {
    const organization = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { ownerId: true },
    });
    if (organization?.ownerId !== id) {
      return {
        response: NextResponse.json({ error: "Forbidden" }, { status: 403 }),
      };
    }
  }

  return auth;
}

/**
 * The users a tenant ADMIN may list or manage, as a Prisma `User` filter.
 *
 * A null organisation must never match another null organisation (the rule in
 * `lib/auth/assert-tenancy.ts`): `organizationId: null` matches every org-less
 * signup on the platform, and an `undefined` is dropped from the query and
 * matches everyone. So the organisation is proved as a non-empty string, and
 * an ADMIN without one reaches only their own row (RA-7647).
 */
export function adminUserScope(user: {
  id: string;
  organizationId: string | null;
}): { organizationId: string } | { id: string } {
  const { organizationId } = user;
  if (typeof organizationId === "string" && organizationId.length > 0) {
    return { organizationId };
  }
  return { id: user.id };
}

/**
 * Store publishing mutates RestoreAssist's platform-owned App Store and Google
 * Play listings, so tenant ADMIN is not sufficient authority. Operators must
 * be explicitly allowlisted by stable User.id in server configuration.
 * Missing or empty configuration deliberately fails closed.
 */
export function verifyStorePublishingOperator(
  auth: AdminAuthResult,
): AdminAuthResult {
  const operatorIds = new Set(
    (process.env.STORE_PUBLISHING_OPERATOR_USER_IDS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  );

  if (!auth.user || !operatorIds.has(auth.user.id)) {
    return {
      response: NextResponse.json({ error: "Forbidden" }, { status: 403 }),
    };
  }

  return auth;
}
