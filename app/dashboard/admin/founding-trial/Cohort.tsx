"use client";

/**
 * Every business on the Founding Trial, the ones waiting on a decision first:
 * days left, their latest feedback, where it went on the planning board, and
 * the buttons to act on it.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { apiErrorMessage } from "@/lib/api-error-message";
import { ASKED_BY, FEEDBACK_ANSWERS, FEEDBACK_TEXT_MAX } from "@/lib/founding-trial/answers";
import type { ClosedEmail, Cohort as CohortData, CohortRow } from "@/lib/founding-trial/cohort";

const URL = "/api/admin/founding-trial/cohort";

const BADGE: Record<CohortRow["state"], { label: string; className: string }> = {
  decide: { label: "Needs you", className: "bg-red-500/10 text-red-700 dark:text-red-300" },
  ending: { label: "Ending soon", className: "bg-red-500/10 text-red-700 dark:text-red-300" },
  email_problem: { label: "Email problem", className: "bg-red-500/10 text-red-700 dark:text-red-300" },
  emails_off: { label: "Emails off", className: "bg-amber-500/10 text-amber-800 dark:text-amber-300" },
  extra_week: { label: "Extra week", className: "bg-amber-500/10 text-amber-800 dark:text-amber-300" },
  quiet: { label: "Quiet", className: "bg-amber-500/10 text-amber-800 dark:text-amber-300" },
  on_track: { label: "On trial", className: "bg-green-500/10 text-green-800 dark:text-green-300" },
  subscribed: { label: "Subscribed", className: "bg-green-500/10 text-green-800 dark:text-green-300" },
  ended: { label: "Ended", className: "bg-neutral-500/10 text-neutral-700 dark:text-neutral-300" },
  closed: { label: "Closed", className: "bg-neutral-500/10 text-neutral-700 dark:text-neutral-300" },
};

/** On the business's own calendar, as its emails say it. */
function shortDate(iso: string, timeZone: string): string {
  const options = { day: "numeric", month: "long" } as const;
  try {
    return new Date(iso).toLocaleDateString("en-AU", { ...options, timeZone });
  } catch {
    return new Date(iso).toLocaleDateString("en-AU", options);
  }
}

const ratingText = (f: CohortRow["feedback"][number]) =>
  f.unused
    ? "Haven't used it"
    : f.rating === null
      ? "Comment"
      : f.rating <= 2
        ? "Not good"
        : f.rating === 3
          ? "OK"
          : "Good";

const CLOSED: Record<ClosedEmail, string> = {
  sent: "Trial closed and the business was emailed.",
  failed: "Trial closed, but the email to the business did not go. Contact them yourself.",
  unconfirmed: "Trial closed, but we cannot tell whether the email to the business arrived. Contact them yourself.",
  emails_off: "Trial closed. They turned our emails off, so tell them yourself.",
  subscribed: "Trial closed, but they have since chosen a plan, so no email was sent.",
  changed: "Trial closed, but their account has changed since, so no email was sent. Check it below.",
  reopened: "Someone reopened this trial straight after you closed it. No email was sent.",
};

type Act = (organizationId: string, action: string, extra?: Record<string, string | boolean | null>) => Promise<boolean>;

function AddFeedback({ row, act, busy }: { row: CohortRow; act: Act; busy: boolean }) {
  const [answer, setAnswer] = useState("");
  const [text, setText] = useState("");
  /** The trial that was running when they began to type. The list can refresh under them. */
  const [about, setAbout] = useState<string | null>(null);
  /** What is in the form now, for a save that finishes after more was typed. */
  const typed = useRef({ answer, text });
  typed.current = { answer, text };
  const newTrial = about !== null && about !== row.startedAt;
  const began = () => setAbout((was) => was ?? row.startedAt);
  const id = `said-${row.organizationId}`;
  return (
    <form
      method="post"
      className="space-y-3 rounded-lg border border-neutral-200 p-3 dark:border-neutral-800"
      onSubmit={async (e) => {
        e.preventDefault();
        const { startedAt } = row;
        if (await act(row.organizationId, "add_feedback", { startedAt, answer, text })) {
          // They may have typed more while it was saving. That is still about the
          // trial it was typed for, whichever one is running by now.
          const kept = {
            answer: typed.current.answer === answer ? "" : typed.current.answer,
            text: typed.current.text === text ? "" : typed.current.text,
          };
          setAnswer(kept.answer);
          setText(kept.text);
          setAbout(kept.answer || kept.text ? startedAt : null);
        }
      }}
    >
      <fieldset className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
        <legend className="mb-2 font-medium">What did they tell you?</legend>
        {FEEDBACK_ANSWERS.map((a) => (
          <label key={a.value} className="flex items-center gap-2">
            <input
              type="radio"
              name={`answer-${row.organizationId}`}
              checked={answer === a.value}
              onChange={() => {
                began();
                setAnswer(a.value);
              }}
            />
            {a.label}
          </label>
        ))}
      </fieldset>
      <label htmlFor={id} className="sr-only">
        What they said
      </label>
      <Textarea
        id={id}
        value={text}
        onChange={(e) => {
          began();
          setText(e.target.value);
        }}
        placeholder="In their words: what to fix, change or add"
        rows={3}
        maxLength={FEEDBACK_TEXT_MAX}
      />
      {newTrial && (
        <p role="alert" className="text-sm text-amber-800 dark:text-amber-300">
          A new trial started while you were typing. Save this only if it is about the new one.
        </p>
      )}
      <Button type="submit" size="sm" disabled={busy || (!answer && !text.trim())}>
        {newTrial ? "Save for the new trial" : "Save feedback"}
      </Button>
    </form>
  );
}

function Business({ row, act, busy }: { row: CohortRow; act: Act; busy: boolean }) {
  const [adding, setAdding] = useState(false);
  /** The row as it was when the box was opened. The list can refresh under it. */
  const [closing, setClosing] = useState<CohortRow | null>(null);
  const [turningOn, setTurningOn] = useState<CohortRow | null>(null);
  const changed = (was: CohortRow | null) =>
    was !== null &&
    (was.updatedAt !== row.updatedAt ||
      (was.state === "ended") !== (row.state === "ended") ||
      was.endsAt !== row.endsAt ||
      // They took a plan, say: there is no trial left to act on.
      was.canClose !== row.canClose ||
      was.lastFeedbackAt !== row.lastFeedbackAt ||
      was.ownerEmail !== row.ownerEmail);
  const shutBoxes = () => {
    setClosing(null);
    setTurningOn(null);
  };
  const [askedBy, setAskedBy] = useState("");
  const seen = closing ?? row;
  const open = !["subscribed", "ended", "closed"].includes(row.state);
  const badge = BADGE[row.state];
  /** With what they were looking at, so an old page or box cannot undo something newer. */
  const decide = (action: string, extra?: Record<string, string | boolean | null>, seen: CohortRow = row) => {
    shutBoxes();
    void act(row.organizationId, action, { seenUpdatedAt: seen.updatedAt, ...extra });
  };
  return (
    <li className="space-y-3 py-5 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="font-medium text-neutral-900 dark:text-white">{row.businessName}</h3>
          <p className="text-sm text-neutral-600 dark:text-neutral-400">
            {row.ownerName ? `${row.ownerName}, ` : ""}
            <a className="underline" href={`mailto:${row.ownerEmail}`}>{row.ownerEmail}</a>
            {row.phone && (
              <>
                , <a className="underline" href={`tel:${row.phone.replace(/[^\d+]/g, "")}`}>{row.phone}</a>
              </>
            )}
          </p>
        </div>
        <Badge className={badge.className}>{badge.label}</Badge>
      </div>

      <p className="text-sm text-neutral-900 dark:text-white">{row.stateText}.</p>
      <p className="text-sm text-neutral-600 dark:text-neutral-400">
        {open && row.endsAt &&
          `Trial ends ${shortDate(row.endsAt, row.timezone)}, ${row.daysLeft} day${row.daysLeft === 1 ? "" : "s"} left. `}
        {`${row.jobs} job${row.jobs === 1 ? "" : "s"} set up. ${row.emailsSent} email${row.emailsSent === 1 ? "" : "s"} sent.`}
      </p>

      {row.feedback.length > 0 && (
        <ul className="space-y-2 text-sm">
          {row.feedback.map((f) => (
            <li key={f.id} className="rounded-lg bg-neutral-50 px-3 py-2 dark:bg-neutral-950">
              <p className="text-neutral-600 dark:text-neutral-400">
                {shortDate(f.at, row.timezone)}: {ratingText(f)}
                {f.ticket?.url && (
                  <a
                    href={f.ticket.url}
                    target="_blank"
                    rel="noreferrer"
                    className="ml-2 underline"
                  >
                    {f.ticket.identifier} in Linear
                  </a>
                )}
                {f.ticket && !f.ticket.url && (
                  <span className="ml-2 text-amber-800 dark:text-amber-300">
                    Not in Linear yet. It is tried again each morning.
                  </span>
                )}
              </p>
              {f.unnamed && (
                <p className="mt-1 text-neutral-600 dark:text-neutral-400">
                  This may be about another of their businesses. They did not say which.
                </p>
              )}
              {f.text && <p className="mt-1 whitespace-pre-wrap text-neutral-900 dark:text-white">{f.text}</p>}
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap gap-2">
        {open && (
          <>
            <Button size="sm" variant="outline" aria-expanded={adding} onClick={() => setAdding(!adding)}>
              Add feedback
            </Button>
            {row.mayGiveExtraWeek && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => decide("extra_week")}>
                Give an extra week
              </Button>
            )}
            {row.state === "emails_off" ? (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => {
                setAskedBy("");
                setTurningOn(row);
              }}>
                They asked for emails again
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => decide(row.feedbackPaused ? "resume_feedback" : "pause_feedback")}
              >
                {row.feedbackPaused ? "Resume feedback emails" : "Pause feedback emails"}
              </Button>
            )}
          </>
        )}
        {row.canClose && (
          <Button size="sm" variant="destructive" disabled={busy} onClick={() => setClosing(row)}>
            Close trial
          </Button>
        )}
        {row.canReopen && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => decide("reopen")}>
            Reopen trial
          </Button>
        )}
      </div>
      {(changed(closing) || changed(turningOn)) && (
        <p role="alert" className="text-sm text-amber-800 dark:text-amber-300">
          This trial changed while the box was open, so nothing was done. Check it, then try again.
        </p>
      )}
      {adding && open && (
        <AddFeedback
          row={row}
          act={(...asked) => {
            shutBoxes();
            return act(...asked);
          }}
          busy={busy}
        />
      )}

      <AlertDialog open={!!turningOn && !changed(turningOn)} onOpenChange={(is) => !is && setTurningOn(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Email {row.businessName} again?</AlertDialogTitle>
            <AlertDialogDescription>
              They turned these emails off. Only turn them on if they asked you to. They will go to{" "}
              {(turningOn ?? row).ownerEmail}. We keep a record of
              who turned them on, when, and how they asked.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <fieldset className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
            <legend className="mb-2 font-medium">How did they ask?</legend>
            {ASKED_BY.map((a) => (
              <label key={a.value} className="flex items-center gap-2">
                <input
                  type="radio"
                  name={`asked-${row.organizationId}`}
                  checked={askedBy === a.value}
                  onChange={() => setAskedBy(a.value)}
                />
                {a.label}
              </label>
            ))}
          </fieldset>
          <AlertDialogFooter>
            <AlertDialogCancel>Leave them off</AlertDialogCancel>
            <AlertDialogAction disabled={!askedBy} onClick={() => {
                const was = turningOn ?? row;
                decide("emails_on", { askedBy, seenOwnerEmail: was.ownerEmail }, was);
              }}>
              Yes, they asked
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!closing && !changed(closing)} onOpenChange={(is) => !is && setClosing(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Close the trial for {seen.businessName}?</AlertDialogTitle>
            <AlertDialogDescription>
              {seen.state !== "decide" && seen.state !== "ended" && (
                <strong className="mb-2 block font-medium text-neutral-900 dark:text-white">
                  {seen.state === "ending"
                    ? "They have not had their full two weeks to answer a reminder."
                    : seen.lastFeedbackAt
                    ? `They last gave feedback on ${shortDate(seen.lastFeedbackAt, seen.timezone)}, and are not due to be closed.`
                    : "They have not had every reminder and the extra week yet."}
                </strong>
              )}
              {seen.state === "ended"
                ? "Their trial is already over. This turns off any free add-ons that are still on."
                : "Their free access ends now."}{" "}
              {seen.emailsOff
                ? "They turned our emails off, so tell them yourself."
                : `We email ${seen.ownerEmail} to say so.`}{" "}
              Their technicians can&apos;t work until there is a paid seat for each of them. Their
              jobs and reports stay saved
              {seen.state === "ended"
                ? ". This cannot be reopened, so to give them more time, grant a new trial."
                : ", and you can reopen the trial later."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep the trial</AlertDialogCancel>
            <AlertDialogAction
              onClick={() =>
                decide("close", {
                  early: seen.state !== "decide" && seen.state !== "ended",
                  ended: seen.state === "ended",
                  seenEndsAt: seen.endsAt,
                  seenFeedbackAt: seen.lastFeedbackAt,
                  seenOwnerEmail: seen.ownerEmail,
                }, seen)
              }
            >
              {seen.emailsOff ? "Close trial" : "Close trial and email them"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  );
}

export default function Cohort({ refreshKey }: { refreshKey: number }) {
  const [data, setData] = useState<CohortData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch(URL);
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.data) throw new Error(apiErrorMessage(body) ?? "");
      setData(body.data as CohortData);
      setError(null);
    } catch (err) {
      setError((err instanceof Error && err.message) || "The trial businesses could not be loaded. Refresh to try again.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const act: Act = async (organizationId, action, extra) => {
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      const res = await fetch(URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ organizationId, action, ...extra }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        await load();
        setError(apiErrorMessage(body) ?? "That did not work. Nothing was changed.");
        return false;
      }
      setNotice(
        action === "close"
          ? CLOSED[body.data?.email as ClosedEmail] ?? CLOSED.failed
          : action === "extra_week"
            ? "Extra week started. They get one reminder, a few days before it ends, so tell them about it yourself."
            : "Saved.",
      );
      await load();
      return true;
    } catch {
      setError("RestoreAssist could not be reached. Check the list before trying again.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
      <CardHeader>
        <CardTitle className="text-neutral-900 dark:text-white">Businesses on trial</CardTitle>
        <CardDescription>
          They are emailed at 15, 10, 5, 3 and 2 days and the day before the trial ends, and asked
          for feedback each week. Requests go to the planning board in Linear. A trial is only
          closed when you close it.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {error && (
          <div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-700 dark:text-red-300">
            {error}
          </div>
        )}
        {notice && (
          <div role="status" className="rounded-lg border border-neutral-200 px-4 py-3 text-sm dark:border-neutral-800">
            {notice}
          </div>
        )}
        {!data && !error && <p className="text-sm text-neutral-600 dark:text-neutral-400">Loading…</p>}

        {data && data.notStarted.length > 0 && (
          <div className="space-y-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm">
            <p>These businesses were already on the trial. Their notices and feedback emails start when you say so.</p>
            <ul className="space-y-2">
              {data.notStarted.map((b) => (
                <li key={b.organizationId} className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    {b.businessName}, trial ends {shortDate(b.endsAt, b.timezone)}
                  </span>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void act(b.organizationId, "start")}>
                    Start emails
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {data && data.trials.length === 0 && (
          <p className="text-sm text-neutral-600 dark:text-neutral-400">
            No business is on the programme yet. Granting a Founding Trial above adds one.
          </p>
        )}
        {data && data.trials.length > 0 && (
          <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">
            {data.trials.map((row) => (
              <Business key={row.organizationId} row={row} act={act} busy={busy} />
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
