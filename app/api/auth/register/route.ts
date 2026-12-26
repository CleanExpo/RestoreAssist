import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { applyRateLimit } from "@/lib/rate-limiter";
import { sanitizeString } from "@/lib/sanitize";
import { validateCsrf } from "@/lib/csrf";
import { sendWelcomeEmail } from "@/lib/email";
import { notifyWelcome } from "@/lib/notifications";
import { sendFounderSignupAlert } from "@/lib/email/founder-signup-alert";
import { logSecurityEvent, extractRequestContext } from "@/lib/security-audit";
import { rejectIfBreached } from "@/lib/auth/password-breach";
import { verifyBotId } from "@/lib/auth/botid";
import { track } from "@/lib/analytics/track";
import {
  FIRST_TOUCH_COOKIE,
  parseFirstTouch,
} from "@/lib/analytics/attribution";
import { recordPublicFunnelEvent } from "@/lib/analytics/record-signup-funnel";
import { apiError } from "@/lib/api-errors";
import { PRICING_CONFIG } from "@/lib/pricing";
import { canonicalEmail, lockEmailIdentity } from "@/lib/email-identity";
import { reservedEmailSignUpMessage } from "@/lib/auth/reserved-email-user-message";
import { deliverEmailOnce } from "@/lib/email-delivery-ledger";
import { ensureWorkspaceForUser } from "@/lib/workspace/provision";

const APP_URL = process.env.NEXTAUTH_URL || "https://restoreassist.app";

// RA-7423: the post-signup notifications (welcome email, in-app notification,
// founder alert, audit log, analytics) are awaited so a rejection can never
// escape (RA-1309), but they held the HTTP response hostage: 15 s on the
// founder's phone and 39 s on a desktop browser on 02-03/09/2026, all spent
// waiting on email sends after the user row was already committed. The
// response now goes out after this cap even if a send is still in flight; the
// sends keep running to completion and every one still has its own .catch.
const SIDE_EFFECT_CAP_MS = 3_000;

// Free-trial grant — sourced from PRICING_CONFIG so the marketing copy
// (signup page, pricing page, welcome email) can never drift from what we
// actually grant. See lib/__tests__/pricing-integrity.test.ts.
const TRIAL_DAYS = PRICING_CONFIG.free.trialDays;
const TRIAL_REPORT_CREDITS = PRICING_CONFIG.free.trialReportCredits;
const TRIAL_QUICK_FILL_CREDITS = PRICING_CONFIG.free.trialQuickFillCredits;
const TRIAL_DURATION_MS = TRIAL_DAYS * 24 * 60 * 60 * 1000;

export async function POST(request: NextRequest) {
  try {
    const csrfError = validateCsrf(request);
    if (csrfError) return csrfError;

    // RA-4990 — was maxRequests: 5/minute, which rejected legitimate bursts
    // (a small office onboarding 5+ employees within a minute; E2E smoke
    // retrying after a transient transaction-timeout; etc.). 10/minute is
    // still strongly abuse-protective (1 signup every 6 s) but tolerates the
    // realistic burst patterns we've actually observed.
    const rateLimited = await applyRateLimit(request, {
      maxRequests: 10,
      prefix: "register",
      failClosedOnUpstashError: true, // RA-6940 — fail closed on limiter-store outage
    });
    if (rateLimited) return rateLimited;

    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid request body",
        status: 400,
      });
    }
    const name = sanitizeString(body.name, 200);
    const email = canonicalEmail(sanitizeString(body.email, 320));
    const { password, acceptedTerms } = body;

    const reservedMsg = reservedEmailSignUpMessage(email);
    if (reservedMsg) {
      return apiError(request, {
        code: "VALIDATION",
        message: reservedMsg,
        status: 400,
      });
    }

    // The retired /signup?invite= flow used to submit invitation data to this
    // endpoint, but this endpoint creates a new ADMIN and organisation. Refuse
    // all legacy invitation-shaped requests so a bypass of the browser redirect
    // cannot turn an invited technician into an unrelated owner account.
    if (body.inviteToken !== undefined || body.signupType === "technician") {
      return apiError(request, {
        code: "VALIDATION",
        message: "Use the secure invitation link to join an organisation",
        status: 400,
      });
    }

    if (!name || !email || !password) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Name, email, and password are required",
        status: 400,
      });
    }

    // RA-1286: bot-detection gate on the public signup endpoint. Vercel BotID
    // auto-bypasses in dev/preview (NODE_ENV !== "production").
    const botCheck = await verifyBotId();
    if (!botCheck.ok) {
      return apiError(request, {
        code: "VALIDATION",
        message: botCheck.reason,
        status: 400,
      });
    }

    // RA-1255: ToS + Privacy acceptance mandatory for new email signups.
    // Server-side re-check — don't trust just the client-side guard.
    if (acceptedTerms !== true) {
      return apiError(request, {
        code: "VALIDATION",
        message:
          "You must accept the Terms of Service and Privacy Policy to create an account",
        status: 400,
      });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Please provide a valid email address",
        status: 400,
      });
    }

    // An invitee may reach this endpoint without legacy invite fields (for
    // example by manually opening /signup). Email identity is the authoritative
    // join key, so refuse self-registration whenever a live invitation exists.
    // Otherwise the same address becomes an unrelated ADMIN + organisation and
    // the original team invitation is stranded.
    const activeInvite = await prisma.userInvite.findFirst({
      where: {
        email: { equals: email.toLowerCase(), mode: "insensitive" },
        usedAt: null,
        expiresAt: { gt: new Date() },
      },
      select: { id: true },
    });
    if (activeInvite) {
      return apiError(request, {
        code: "CONFLICT",
        message:
          "A team invitation is waiting for this email. Use the secure invitation link instead.",
        status: 409,
      });
    }

    // RA-1258: raise floor to 12 chars per NIST SP 800-63B / OWASP 2024.
    if (typeof password !== "string" || password.length < 12) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Password must be at least 12 characters",
        status: 400,
      });
    }

    // RA-1591 — HIBP k-anonymity breach check. Fails open on network
    // error (rejectIfBreached returns null); only blocks when HIBP
    // confirms the password has been seen in a known breach.
    const breachMsg = await rejectIfBreached(password);
    if (breachMsg) {
      return apiError(request, {
        code: "VALIDATION",
        message: breachMsg,
        status: 400,
      });
    }

    // RA-1340: hash password FIRST so the duplicate-email path takes the
    // same ~250ms bcrypt cost as the create path. Previously the hash only
    // ran after the uniqueness check — a ~250ms timing oracle revealed
    // whether an email was registered, even with a generic error message.
    const hashedPassword = await bcrypt.hash(password, 12);

    const existingUser = await prisma.user.findUnique({
      where: { email },
    });
    if (existingUser) {
      return apiError(request, {
        code: "CONFLICT",
        message: "User with this email already exists",
        status: 400,
      });
    }

    // All registrations create an ADMIN user with their own organisation
    const canCreateOrganization = Boolean(prisma.organization?.create);

    if (!canCreateOrganization) {
      return apiError(request, {
        code: "INTERNAL",
        message: "Registration is temporarily unavailable",
        status: 503,
      });
    }

    try {
      const updatedUser = await prisma.$transaction(
        async (tx) => {
          await lockEmailIdentity(tx, email);
          const inviteInsideClaim = await tx.userInvite.findFirst({
            where: {
              email: { equals: email, mode: "insensitive" },
              usedAt: null,
              expiresAt: { gt: new Date() },
            },
            select: { id: true },
          });
          if (inviteInsideClaim) {
            throw new Error("ACTIVE_INVITE_FOR_EMAIL");
          }
          const user = await tx.user.create({
            data: {
              name,
              email,
              password: hashedPassword,
              role: "ADMIN",
              subscriptionStatus: "TRIAL",
              creditsRemaining: TRIAL_REPORT_CREDITS,
              totalCreditsUsed: 0,
              trialEndsAt: new Date(Date.now() + TRIAL_DURATION_MS),
              quickFillCreditsRemaining: TRIAL_QUICK_FILL_CREDITS,
              totalQuickFillUsed: 0,
            },
          });
          const orgName = `${name}'s Organisation`;
          const org = await tx.organization.create({
            data: { name: orgName, ownerId: user.id },
          });
          return await tx.user.update({
            where: { id: user.id },
            data: { organizationId: org.id },
          });
        },
        // RA-4989 — Prisma's default maxWait is 2s and default timeout is 5s.
        // On slow connections (sandbox DB regularly returns 2-4s health-check
        // latency; cold starts on the connection pool can push the first
        // transaction-start past 2s), registration intermittently failed with
        // "Transaction API error: Unable to start a transaction in the given
        // time", leaving zero orphan user state (try/catch below converts to a
        // structured 500 with no DB write). Widening to 10s/30s gives slow-DB
        // sessions room without changing prod hot-path behaviour (steady-state
        // sandbox + prod transactions complete in <100ms).
        { maxWait: 10_000, timeout: 30_000 },
      );
      // J-10 — a new business needs its Workspace from day one: add-on and
      // seat entitlements live on it, and checkPaymentGate answers 402
      // NO_WORKSPACE without one. Idempotent. A failure is logged, not fatal:
      // the account exists, and the AI-key setup step repairs it the same way.
      try {
        await ensureWorkspaceForUser(updatedUser.id);
      } catch (err) {
        console.error("[Register] workspace provisioning failed:", err);
      }
      // RA-1309 — await all post-transaction side effects via allSettled so
      // they run concurrently but we don't return the HTTP response until
      // they're done. Previous code fired them as unawaited fire-and-forgets
      // which (a) could race with NextAuth's first session write on the
      // replica, and (b) meant unhandled rejections crashed the process
      // instead of being caught locally. allSettled guarantees one of the
      // callback `.catch()`s swallows each rejection so nothing bubbles.
      const reqCtx = extractRequestContext(request);
      const sideEffectsStartedAt = Date.now();
      const sideEffects = Promise.allSettled([
        deliverEmailOnce({
          idempotencyKey: `signup-welcome:${updatedUser.id}`,
          kind: "SIGNUP_WELCOME",
          recipient: email,
          payloadIdentity: `${updatedUser.id}|${email}|${APP_URL}`,
          send: () =>
            sendWelcomeEmail({
              recipientEmail: email,
              recipientName: name,
              loginUrl: `${APP_URL}/login`,
              trialDays: TRIAL_DAYS,
              trialCredits: TRIAL_REPORT_CREDITS,
              idempotencyKey: `signup-welcome:${updatedUser.id}`,
            }),
        }).catch((err) =>
          console.error("[Register] Welcome email failed:", err),
        ),
        notifyWelcome(updatedUser.id).catch((err) =>
          console.error("[Register] notifyWelcome failed:", err),
        ),
        // Launch-night Unit 4 — tell the founder a stranger just signed up.
        // Self-swallowing (see lib/email/founder-signup-alert.ts); the extra
        // .catch is belt-and-braces so the signup response can never depend
        // on an alert.
        sendFounderSignupAlert({
          userId: updatedUser.id,
          name,
          email,
          trialEndsAt: updatedUser.trialEndsAt ?? null,
          creditsRemaining: updatedUser.creditsRemaining ?? 0,
        }).catch((err) =>
          console.error("[Register] founder signup alert failed:", err),
        ),
        // Sample data is now seeded by /api/setup/activate (Phase 5+),
        // branded with the user's hydrated business profile instead of
        // generic placeholders. See docs/superpowers/specs/2026-05-12-onboarding-redesign-design.md.
        logSecurityEvent({
          eventType: "ACCOUNT_REGISTERED",
          userId: updatedUser.id,
          email: updatedUser.email,
          ...reqCtx,
          details: { role: "ADMIN", hasOrganization: true },
        }).catch(() => {}),
        // RA-1246 — signup_completed (unconditional)
        track(updatedUser.id, "signup_completed", {
          hasOrganization: true,
          method: "credentials",
          attribution: parseFirstTouch(
            request.cookies.get(FIRST_TOUCH_COOKIE)?.value,
          ),
        }).catch(() => {}),
        recordPublicFunnelEvent({
          eventName: "signup_succeeded",
          attribution: parseFirstTouch(
            request.cookies.get(FIRST_TOUCH_COOKIE)?.value,
          ),
          userId: updatedUser.id,
        }).catch(() => {}),
      ]);
      let capTimer: ReturnType<typeof setTimeout> | undefined;
      const capped = await Promise.race([
        sideEffects.then(() => false),
        new Promise<boolean>((resolve) => {
          capTimer = setTimeout(() => resolve(true), SIDE_EFFECT_CAP_MS);
        }),
      ]);
      if (capTimer) clearTimeout(capTimer);
      if (capped) {
        console.warn(
          `[Register] notifications still running after ${SIDE_EFFECT_CAP_MS}ms; responding now (user ${updatedUser.id})`,
        );
        void sideEffects.then(() =>
          console.log(
            `[Register] notifications finished after ${Date.now() - sideEffectsStartedAt}ms (user ${updatedUser.id})`,
          ),
        );
      }
      const { password: _, ...userWithoutPassword } = updatedUser;
      return NextResponse.json(
        { message: "User created successfully", user: userWithoutPassword },
        { status: 201 },
      );
    } catch (e) {
      // RA-1800 — P2002 from the user.create inside the transaction means a
      // duplicate email slipped past the findUnique check (race condition).
      // Return 400 CONFLICT, not 500, so the client can surface a useful message.
      const eCode =
        (e as { code?: string; cause?: { code?: string } })?.code ??
        (e as { cause?: { code?: string } })?.cause?.code;
      if (eCode === "P2002") {
        return apiError(request, {
          code: "CONFLICT",
          message: "User with this email already exists",
          status: 400,
        });
      }
      if (e instanceof Error && e.message === "ACTIVE_INVITE_FOR_EMAIL") {
        return apiError(request, {
          code: "CONFLICT",
          message:
            "A team invitation is waiting for this email. Use the secure invitation link instead.",
          status: 409,
        });
      }
      // RA-1305 — the previous fallback created a User-only row (no
      // Organization, no organizationId) and returned 201 with warning
      // text. That left an ADMIN user orphaned from any org, which
      // NPEs downstream code that assumes `user.organization.members`
      // etc. Worse: the user record would require manual DB cleanup
      // before they could re-register (P2002 on email).
      // Correct behaviour: the transaction failed → nothing was
      // committed → return 500 and let the client retry. No orphan.
      console.error(
        "[Register] Organisation setup failed — returning 500, no orphan user created:",
        e instanceof Error ? e.message : String(e),
      );
      return NextResponse.json(
        {
          error: "Registration failed — please try again.",
          detail:
            "Organisation setup transaction aborted; no partial user was created.",
        },
        { status: 500 },
      );
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Unknown error";
    const stack = error instanceof Error ? error.stack : undefined;
    console.error(
      "[Register] Registration error:",
      message,
      stack ?? String(error),
    );
    // RA-1800 — check both error.code and error.cause.code; Prisma wraps
    // transaction P2002s differently depending on context.
    const prismaError = error as { code?: string; cause?: { code?: string } };
    const p2002 =
      prismaError?.code === "P2002" || prismaError?.cause?.code === "P2002";
    if (p2002) {
      return apiError(request, {
        code: "CONFLICT",
        message: "User with this email already exists",
        status: 400,
      });
    }
    return apiError(request, {
      code: "INTERNAL",
      message: "Registration failed. Please try again.",
      status: 500,
      err: error,
      stage: "register",
    });
  }
}
