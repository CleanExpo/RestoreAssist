import { createHash } from "crypto";
import { after, NextRequest, NextResponse } from "next/server";
import { apiError, fromException } from "@/lib/api-errors";
import { recordTrialFeedback, setTrialEmails } from "@/lib/founding-trial/feedback";
import { readFeedbackToken, type TrialRef } from "@/lib/founding-trial/feedback-link";
import { fileFeedbackById } from "@/lib/founding-trial/planning";
import { reportError } from "@/lib/observability";
import { prisma } from "@/lib/prisma";
import { applyRateLimit } from "@/lib/rate-limiter";

export const dynamic = "force-dynamic";

const RATE_WINDOW_MS = 15 * 60 * 1000;

function trialFrom(token: string | null): TrialRef | null {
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
  const trial = trialFrom(token);

  // Before the limits below, and whatever the form holds: asking us to stop
  // always works. The signature is the guard. Turning them on again can wait, and
  // each time is kept on record, so that has a limit.
  const emails = request.nextUrl.searchParams.get("emails");
  if (trial && emails === "start") {
    const often = await applyRateLimit(request, {
      maxRequests: 10,
      windowMs: RATE_WINDOW_MS,
      prefix: "trial-emails-start",
      key: trial.enrolmentId,
    });
    if (often) return often;
  }
  if (trial && (emails === "stop" || emails === "start")) {
    try {
      const saved = await setTrialEmails(prisma, trial, emails === "start");
      const form = await request.formData().catch(() => null);
      // A mail app's own Unsubscribe button expects a plain yes, not a page.
      return form?.has("List-Unsubscribe")
        ? NextResponse.json({ data: { ok: true } })
        : // Not saved: the page says the link is from an earlier trial.
          to({ token: token!, emails, ...(saved ? { done: "1" } : {}) });
    } catch (error) {
      return fromException(request, error, { stage: "trial-feedback.emails" });
    }
  }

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

  if (!trial) {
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
    const recorded = await recordTrialFeedback(prisma, {
      ...trial,
      answer: form.get("answer"),
      text: form.get("text"),
    });
    if (!recorded.ok) {
      if (recorded.reason === "empty") return to({ token: token!, missing: "1" });
      // The page says which: an earlier trial's link, or a business now gone.
      return to(recorded.reason === "earlier_trial" ? { token: token! } : { gone: "1" });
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
