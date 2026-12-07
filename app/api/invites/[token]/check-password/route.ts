/**
 * RA-8962 — Step-1 password check for the invitation page.
 *
 * POST /api/invites/[token]/check-password  (public; the token is the key)
 *   Body: { password: string }
 *   200 { ok: true }          the password may be used
 *   400 VALIDATION            too short, or in a known breach list; the
 *                             message is shown beside the password box and
 *                             `error.fields.password` names the box
 *   404 / 410                 the invite is unknown, used or expired
 *
 * Before this, a breached password was refused only by the final accept call,
 * on step 2, while the password box sat on step 1.
 *
 * The check needs a live invite so this is not an open breach-lookup service.
 * An unreachable breach service fails open (rejectIfBreached), exactly as the
 * accept route does; the accept route checks again, so nothing is bypassed.
 */

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { validateCsrf } from "@/lib/csrf";
import { applyRateLimit } from "@/lib/rate-limiter";
import { isUserInviteToken } from "@/lib/public-token-shape";
import { apiError } from "@/lib/api-errors";
import { rejectIfBreached } from "@/lib/auth/password-breach";
import {
  INVITE_PASSWORD_MIN_LENGTH,
  INVITE_PASSWORD_TOO_SHORT_MESSAGE,
} from "@/lib/invites/password-rules";

interface RouteContext {
  params: Promise<{ token: string }>;
}

export async function POST(req: NextRequest, { params }: RouteContext) {
  const rateLimited = await applyRateLimit(req, {
    maxRequests: 30,
    windowMs: 15 * 60 * 1000,
    prefix: "invite-check-password",
  });
  if (rateLimited) return rateLimited;

  const csrfError = validateCsrf(req, { requireOrigin: true });
  if (csrfError) return csrfError;

  const { token } = await params;
  if (!token || !isUserInviteToken(token)) {
    return apiError(req, {
      code: "NOT_FOUND",
      message: "Invite not found",
      status: 404,
    });
  }

  let password = "";
  try {
    const body = await req.json();
    password = typeof body?.password === "string" ? body.password : "";
  } catch {
    return apiError(req, {
      code: "VALIDATION",
      message: "Invalid request body",
      status: 400,
    });
  }

  const invite = await prisma.userInvite.findUnique({
    where: { token },
    select: { usedAt: true, expiresAt: true },
  });
  if (!invite) {
    return apiError(req, {
      code: "NOT_FOUND",
      message: "Invite not found",
      status: 404,
    });
  }
  if (invite.usedAt || invite.expiresAt < new Date()) {
    return apiError(req, {
      code: "GONE",
      message: "This invite is no longer available",
      status: 410,
    });
  }

  if (password.length < INVITE_PASSWORD_MIN_LENGTH) {
    return apiError(req, {
      code: "VALIDATION",
      message: INVITE_PASSWORD_TOO_SHORT_MESSAGE,
      status: 400,
      fields: { password: INVITE_PASSWORD_TOO_SHORT_MESSAGE },
    });
  }

  const breachMessage = await rejectIfBreached(password);
  if (breachMessage) {
    return apiError(req, {
      code: "VALIDATION",
      message: breachMessage,
      status: 400,
      fields: { password: breachMessage },
    });
  }

  return NextResponse.json({ ok: true });
}
