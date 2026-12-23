import { createHash } from "crypto";
import { after, NextRequest, NextResponse } from "next/server";
import { apiError, fromException } from "@/lib/api-errors";
import { recordTrialFeedback, setTrialEmails } from "@/lib/founding-trial/feedback";
import { readFeedbackToken } from "@/lib/founding-trial/feedback-link";
import { fileFeedbackById } from "@/lib/founding-trial/planning";
import { reportError } from "@/lib/observability";
import { prisma } from "@/lib/prisma";
import { applyRateLimit } from "@/lib/rate-limiter";

export const dynamic = "force-dynamic";

const RATE_WINDOW_MS = 15 * 60 * 1000;

function enrolmentFrom(token: string | null): string | null {
  try {
    return readFeedbackToken(token);
  } catch (error) {
    // A missing secret cannot verify anything, so it is refused, not accepted.
    reportError(error, { stage: "trial-feedback.token" });
    return null;
  }
}

const to = (query: Record<string, string>) =>
  new NextResponse(null, {
    status: 303,
    headers: { Location: `/trial-feedback?${new URLSearchParams(query)}` },
  });

/**
 * The weekly feedback form in Founding Trial emails. Public by design: the
 * signed token is the authority, and it can only add feedback for one business.
 * A plain form post, so it works on any phone with or without JavaScript.
 * With ?emails=stop or start it turns the programme's emails off or on instead.
 */
export async function POST(request: NextRequest) {
  const token = request.nextUrl.searchParams.get("token");

  const byAddress = await applyRateLimit(request, {
    maxRequests: 30,
    windowMs: RATE_WINDOW_MS,
    prefix: "trial-feedback-ip",
  });
  if (byAddress) return byAddress;
  const byToken = await applyRateLimit(request, {
    maxRequests: 10,
    windowMs: RATE_WINDOW_MS,
    prefix: "trial-feedback-token",
    key: createHash("sha256").update(token ?? "").digest("hex"),
  });
  if (byToken) return byToken;

  const enrolmentId = enrolmentFrom(token);
  if (!enrolmentId) {
    return apiError(request, {
      code: "VALIDATION",
      message: "This feedback link is invalid or incomplete.",
      status: 400,
    });
  }

  try {
    const form = await request.formData().catch(() => null);
    if (!form) {
      return apiError(request, {
        code: "VALIDATION",
        message: "The form did not arrive complete. Go back and press the button again.",
        status: 400,
      });
    }
    const emails = request.nextUrl.searchParams.get("emails");
    if (emails === "stop" || emails === "start") {
      await setTrialEmails(prisma, enrolmentId, emails === "start");
      // A mail app's own Unsubscribe button expects a plain yes, not a page.
      return form.has("List-Unsubscribe")
        ? NextResponse.json({ data: { ok: true } })
        : to({ token: token!, emails, done: "1" });
    }
    const recorded = await recordTrialFeedback(prisma, {
      enrolmentId,
      answer: form.get("answer"),
      text: form.get("text"),
    });
    if (!recorded.ok) {
      return recorded.reason === "empty"
        ? to({ token: token!, missing: "1" })
        : to({ gone: "1" });
    }
    // The person is not kept waiting on Linear; the daily run retries a miss.
    if (!recorded.repeat) {
      after(() =>
        fileFeedbackById(prisma, recorded.feedbackId).catch((err) =>
          reportError(err, { stage: "trial-feedback.file" }),
        ),
      );
    }
    return to({ done: "1" });
  } catch (error) {
    return fromException(request, error, { stage: "trial-feedback" });
  }
}
