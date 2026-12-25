import type { Metadata } from "next";
import { Button } from "@/components/ui/button";
import { BRAND } from "@/lib/brand";
import { FEEDBACK_ANSWERS, FEEDBACK_TEXT_MAX, findAnswer } from "@/lib/founding-trial/answers";
import { mayTurnOn } from "@/lib/founding-trial/feedback";
import { addressMark, readFeedbackToken, type LinkRef } from "@/lib/founding-trial/feedback-link";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

// Protected only by the secrecy of the URL. It must serve noindex, and
// robots.txt must not Disallow it, or a crawler could never read the noindex.
export const metadata: Metadata = {
  title: "Trial feedback",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

// Its own light surface: people arrive from an email, signed in or not.
function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="min-h-screen bg-slate-50 px-5 py-10 text-slate-900">
      <div className="mx-auto max-w-md">
        <p className="text-sm font-semibold">RestoreAssist</p>
        {children}
      </div>
    </main>
  );
}

function Message({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Shell>
      <div role="status">
        <h1 className="mt-6 text-2xl font-semibold">{title}</h1>
        <p className="mt-3 text-base text-slate-700">{children}</p>
      </div>
    </Shell>
  );
}

function trialFrom(token: string | undefined): LinkRef | null {
  try {
    return readFeedbackToken(token);
  } catch {
    return null;
  }
}

function EmailChoice(props: {
  token: string;
  business: string;
  choice: "stop" | "start";
  done: boolean;
  /** The trial is still going, so say that stopping the emails does not end it. */
  running: boolean;
  /** Only a link from their latest trial, sent to the address they use now, turns the emails on again. */
  mayStart: boolean;
}) {
  const { business, done } = props;
  const stopped = props.choice === "stop";
  const next = done && stopped ? "start" : props.choice;
  const title = done
    ? stopped ? "These emails are off" : "These emails are back on"
    : stopped ? "Stop the trial emails?" : "Turn the trial emails back on?";
  const we = `We ${done ? "will" : "would"}`;
  let what: string;
  if (!props.running) {
    what = `The trial for ${business} has ended. ${stopped ? `${we} not email you again about this trial or a newer one.` : `${we} only email you again if you are given another one.`}`;
  } else if (stopped) {
    what = `${we} no longer email you about feedback or when the trial for ${business} ends. The trial itself carries on. You can still see the days left inside RestoreAssist.`;
  } else {
    what = `${we} email you again for feedback and before the trial for ${business} ends.`;
  }
  return (
    <Shell>
      <h1 className="mt-6 text-2xl font-semibold">{title}</h1>
      <p className="mt-3 text-base text-slate-700">{what}</p>
      {(!done || (stopped && props.mayStart)) && (
        <form
          method="post"
          action={`/api/trial-feedback?${new URLSearchParams({ token: props.token, emails: next })}`}
          className="mt-6"
        >
          <Button type="submit" size="touch" className="w-full bg-slate-900 text-base text-white hover:bg-slate-800">
            {next === "stop" ? "Stop these emails" : "Turn them back on"}
          </Button>
        </form>
      )}
    </Shell>
  );
}

// Nothing is written on load: mail scanners open every link in an email, and
// that must not count as feedback from the business.
export default async function TrialFeedbackPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const { token, answer, done, missing, emails } = await searchParams;

  if (done === "1" && !emails) {
    return (
      <Message title="Thanks, we have it">
        Your feedback goes straight to the person who decides what we build next. You can close this
        page.
      </Message>
    );
  }

  const trial = trialFrom(token);
  const enrolment = trial
    ? await prisma.foundingTrialEnrolment.findUnique({
        where: { id: trial.enrolmentId },
        select: {
          startedAt: true,
          closedAt: true,
          emailsStoppedAt: true,
          organization: {
            select: { name: true, tradingName: true, owner: { select: { trialEndsAt: true, email: true } } },
          },
        },
      })
    : null;
  if (!enrolment || !trial || !token) {
    return (
      <Message title="This link does not work">
        It may have been cut short. Open the link from the email again, or email{" "}
        {BRAND.company.supportEmail}.
      </Message>
    );
  }

  const business = enrolment.organization.tradingName || enrolment.organization.name;
  if (emails === "stop" || emails === "start") {
    const mayStart = await mayTurnOn(prisma, trial);
    if (emails === "start" && !mayStart) {
      return (
        <Message title="This link is out of date">
          It cannot turn the emails on again. Use the link in our latest email, or email{" "}
          {BRAND.company.supportEmail} and we will do it for you.
        </Message>
      );
    }
    const { trialEndsAt } = enrolment.organization.owner;
    return (
      <EmailChoice
        token={token}
        business={business}
        choice={emails}
        // An old confirmation page, opened again after they changed their mind, asks.
        done={done === "1" && !!enrolment.emailsStoppedAt === (emails === "stop")}
        running={!enrolment.closedAt && !!trialEndsAt && trialEndsAt > new Date()}
        mayStart={mayStart}
      />
    );
  }
  if (
    trial.startedAt.getTime() !== enrolment.startedAt.getTime() ||
    trial.sentTo !== addressMark(enrolment.organization.owner.email)
  ) {
    return (
      <Message title="This link is out of date">
        Use the link in our latest email, or give your feedback inside RestoreAssist.
      </Message>
    );
  }
  const chosen = findAnswer(answer);

  return (
    <Shell>
      <form method="post" action={`/api/trial-feedback?token=${encodeURIComponent(token)}`} className="mt-6">
        <fieldset>
          <legend className="text-2xl font-semibold">How did RestoreAssist go this week?</legend>
          <p className="mt-1 text-sm text-slate-600">For {business}</p>
          {missing === "1" && (
            <p role="alert" className="mt-4 rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800">
              Pick an answer or write a line, then press Send.
            </p>
          )}
          <div className="mt-5 grid grid-cols-2 gap-3">
            {FEEDBACK_ANSWERS.map((a) => (
              <label
                key={a.value}
                className="flex min-h-14 cursor-pointer items-center gap-3 rounded-md border border-slate-300 bg-white px-4 py-3 text-base font-medium has-[:checked]:border-slate-900 has-[:checked]:bg-slate-100 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-slate-900"
              >
                <input
                  type="radio"
                  name="answer"
                  value={a.value}
                  defaultChecked={chosen?.value === a.value}
                  className="size-5 accent-slate-900"
                />
                {a.label}
              </label>
            ))}
          </div>
        </fieldset>
        <label htmlFor="text" className="mt-6 block text-base font-medium">
          What should we fix, change or add? <span className="font-normal text-slate-600">(optional)</span>
        </label>
        <textarea
          id="text"
          name="text"
          rows={5}
          maxLength={FEEDBACK_TEXT_MAX}
          className="mt-2 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-base text-slate-900 focus-visible:outline-2 focus-visible:outline-slate-900"
        />
        <Button type="submit" size="touch" className="mt-5 w-full bg-slate-900 text-base text-white hover:bg-slate-800">
          Send
        </Button>
      </form>
    </Shell>
  );
}
