"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import {
  DRYING_CATEGORIES,
  DRYING_CLASSES,
  agreedOption,
  certifyDryingGoal,
  loadDryingGoal,
  startDryingGoal,
  type AttestedReading,
  type CertifyResult,
  type DryingGoal,
  type MeasuredAgain,
} from "@/lib/drying-goal/client";
import { moistureText } from "@/lib/moisture/units";
import {
  OFFLINE_CONTEXT_EVENT,
  beginCapture,
  isSameSignIn,
  type CaptureOwner,
} from "@/lib/offline/account-boundary";
import { onSyncQueueChanged } from "@/lib/offline/sync-status-event";
import { useQueuedReadings } from "@/lib/offline/use-queued-readings";

interface DryingGoalPanelProps {
  inspectionId: string;
  areas: ReadonlyArray<{ category: string | null; class: string | null }>;
  /** Changes when a reading is added, so the goal is read again. */
  readingsVersion?: number;
  /** A reading on this page is being sent, so these aren't the latest yet. */
  savingReading?: boolean;
}

const selectClass =
  "w-full rounded-lg border border-neutral-200 bg-white px-3 py-2 text-sm text-neutral-900 dark:border-slate-700 dark:bg-slate-800 dark:text-white";
const mutedClass = "text-sm text-neutral-600 dark:text-slate-300";

/** The business's date, so it agrees with the drying log on any device. */
const dayIn = (timeZone: string | undefined) => (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleDateString("en-AU", {
        day: "numeric",
        month: "short",
        year: "numeric",
        timeZone,
      })
    : "date not recorded";

/** Two readings on one day need their times to be told apart. */
const momentIn = (timeZone: string | undefined) => (iso: string | null) =>
  iso
    ? `${dayIn(timeZone)(iso)}, ${new Date(iso).toLocaleTimeString("en-AU", { hour: "numeric", minute: "2-digit", timeZone })}`
    : "date not recorded";

/** To a tenth, so two pins close together don't read as the same place. */
const share = (part: number) => `${Math.round(part * 1000) / 10}%`;

/** Enough to find the point: room, material, depth, floor and place on the plan. */
const pointDetail = ({ room, area, location, surfaceType, depth, floor, mapX, mapY }: AttestedReading) =>
  [
    room && room !== location && room,
    area && area !== location && area !== room && `${area} area`,
    surfaceType,
    depth,
    floor != null && (floor === 0 ? "ground floor" : `floor ${floor}`),
    mapX != null && mapY != null && `pin ${share(mapX)} across and ${share(mapY)} down the plan`,
  ]
    .filter(Boolean)
    .join(", ");

const STATUS_WORDS = {
  "at-goal": "at goal",
  "above-goal": "above goal",
  "not-compared": "nothing to compare it with yet",
  "measured-again": "above goal then, measured again later",
} as const;

const readingLine = (r: AttestedReading, day: (iso: string | null) => string) =>
  [
    `${r.location} (${pointDetail(r)}): ${moistureText(r.moistureLevel, r.unit)}`,
    r.goal !== null && `goal ${r.goal}% from ${r.basis === "guide" ? "the starting guide" : "the reference"}`,
    r.status && STATUS_WORDS[r.status],
  ]
    .filter(Boolean)
    .join(", ") + `. Read ${day(r.recordedAt)}.`;

/** One group of the readings being signed for. */
function EvidenceList({
  title,
  readings,
  day,
  children,
}: {
  title: string;
  readings: AttestedReading[];
  day: (iso: string | null) => string;
  children?: (reading: AttestedReading) => React.ReactNode;
}) {
  return (
    <div>
      <p className="font-medium">
        {title} ({readings.length})
      </p>
      {readings.length === 0 ? (
        <p>None yet.</p>
      ) : (
        <ul className="mt-1 list-disc space-y-1 pl-5">
          {readings.map((r) => (
            <li key={r.id}>
              {readingLine(r, day)}
              {children?.(r)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const isSigned = (goal: DryingGoal) =>
  goal.goalAchieved && Boolean(goal.signedOffBy) && goal.signOffCurrent;

/**
 * Start the drying goal, then certify and sign it off (RA-8804). Each job gets
 * its own panel, so a tick or an answer never carries over to another job.
 */
export default function DryingGoalPanel(props: DryingGoalPanelProps) {
  return <JobDryingGoal key={props.inspectionId} {...props} />;
}

function JobDryingGoal({
  inspectionId,
  areas,
  readingsVersion = 0,
  savingReading = false,
}: DryingGoalPanelProps) {
  const fieldId = useId();
  const [goal, setGoal] = useState<DryingGoal | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [category, setCategory] = useState(() =>
    agreedOption(areas.map((area) => area.category), DRYING_CATEGORIES),
  );
  const [waterClass, setWaterClass] = useState(() =>
    agreedOption(areas.map((area) => area.class), DRYING_CLASSES),
  );
  const [confirmed, setConfirmed] = useState(false);
  const [measuredAgain, setMeasuredAgain] = useState<MeasuredAgain>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<CertifyResult | null>(null);

  // Only the newest request may change the screen: an older, slower answer
  // could bring back a sign-off that no longer holds.
  const newest = useRef(0);
  const loadFailed = useRef(false);
  const readingRound = useRef(0);
  const load = useCallback(async () => {
    const request = ++newest.current;
    try {
      const latest = await loadDryingGoal(inspectionId);
      if (request !== newest.current) return null;
      setGoal(latest);
      setState("ready");
      // Someone else may have signed off since this person was refused.
      if (loadFailed.current || (latest && isSigned(latest))) setError(null);
      loadFailed.current = false;
      return latest;
    } catch (err) {
      if (request !== newest.current) return null;
      setError((err as Error).message);
      loadFailed.current = true;
      setState("failed");
      return null;
    }
  }, [inspectionId]);

  useEffect(() => {
    readingRound.current += 1;
    setConfirmed(false);
    setError(null);
    setState("loading");
    void load();
  }, [load, readingsVersion]);

  /**
   * `saved` says whether the reloaded goal shows this work was recorded, by
   * this request or by someone else's at the same moment.
   */
  const run = async (
    work: () => Promise<CertifyResult | void>,
    saved: (goal: DryingGoal) => boolean,
  ) => {
    const round = readingRound.current;
    // A reading added while we waited makes this answer about older readings.
    const outOfDate = () => round !== readingRound.current;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const answer = await work();
      if (answer && !outOfDate()) {
        setResult(answer);
        setConfirmed(false);
      }
      await load();
    } catch (err) {
      const latest = await load();
      if (!outOfDate() && !(latest && saved(latest))) setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const signed = goal !== null && isSigned(goal);
  const version = goal?.evidenceVersion;
  const day = dayIn(goal?.timeZone);
  const moment = momentIn(goal?.timeZone);

  // A "still wet" list is only true of the readings it was judged on.
  const resultCurrent = result?.evidenceVersion === version;

  // A reading still on this device isn't on the job, so nobody can sign as if
  // these were the latest. Any change to the queue may have put one on the job,
  // so the goal is read again each time, whatever the count says.
  const queued = useQueuedReadings(inspectionId);
  useEffect(
    () =>
      onSyncQueueChanged(() => {
        // Never show an old sign-off while the goal is being read again.
        if (signed) setState("loading");
        void load();
      }),
    [load, signed],
  );
  // The answers already given at the last sign-off are shown, never assumed.
  const unanswered = (goal?.evidence ?? []).some(
    (r) =>
      r.status === "not-compared" ||
      ((r.status === "above-goal" || r.status === "measured-again") && !measuredAgain[r.id]),
  );
  const measured = (goal?.evidence ?? []).some((r) => r.kind === "point");
  const canSign = queued.count === 0 && !savingReading && measured && !unanswered;
  const savingNow = useRef(savingReading);
  savingNow.current = savingReading;
  // The answers and the tick are one person's. When someone else signs in on
  // this device, they start again.
  const heldBy = useRef<CaptureOwner | null>(null);
  useEffect(() => {
    const onAccount = () => {
      if (!heldBy.current || isSameSignIn(heldBy.current)) return;
      heldBy.current = null;
      setConfirmed(false);
      setMeasuredAgain({});
      setResult(null);
      setState("loading");
      void load();
    };
    window.addEventListener(OFFLINE_CONTEXT_EVENT, onAccount);
    return () => window.removeEventListener(OFFLINE_CONTEXT_EVENT, onAccount);
  }, [load]);
  const certify = async (evidenceVersion: string) => {
    const signer = heldBy.current ?? beginCapture();
    // One may have been saved on this device since the last look.
    const waiting = await queued.look();
    if (waiting !== 0 || savingNow.current) {
      setConfirmed(false);
      return;
    }
    return certifyDryingGoal(inspectionId, evidenceVersion, measuredAgain, signer);
  };

  // A tick and the answers were given for the readings shown at the time.
  useEffect(() => {
    setConfirmed(false);
    setMeasuredAgain({});
  }, [version]);

  // Readings can be added in another tab or by someone else, so look again
  // when the person comes back, and don't show an old sign-off meanwhile.
  useEffect(() => {
    const lookAgain = async () => {
      if (document.visibilityState === "hidden" || busy || state !== "ready") return;
      if (signed) setState("loading");
      await load();
    };
    const onReturn = () => void lookAgain();
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [busy, load, signed, state]);

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium text-neutral-700 dark:text-slate-200">
          Drying goal
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {state === "loading" && <p className={mutedClass}>Loading the drying goal…</p>}

        {state === "failed" && (
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setError(null);
              setState("loading");
              void load();
            }}
          >
            Try again
          </Button>
        )}

        {state === "ready" && !goal && (
          <form
            method="post"
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              void run(
                () =>
                  startDryingGoal(inspectionId, {
                    targetCategory: category,
                    targetClass: waterClass,
                  }),
                () => true,
              );
            }}
          >
            <p className={mutedClass}>
              Start the drying goal when drying begins. It must be met and signed
              off before the claim can move past drying.
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={`${fieldId}-category`}>Water category</Label>
                <select
                  id={`${fieldId}-category`}
                  className={selectClass}
                  value={category}
                  disabled={busy}
                  onChange={(event) => setCategory(event.target.value)}
                >
                  <option value="">Choose a category</option>
                  {DRYING_CATEGORIES.map((option) => (
                    <option key={option}>{option}</option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${fieldId}-class`}>Drying class</Label>
                <select
                  id={`${fieldId}-class`}
                  className={selectClass}
                  value={waterClass}
                  disabled={busy}
                  onChange={(event) => setWaterClass(event.target.value)}
                >
                  <option value="">Choose a class</option>
                  {DRYING_CLASSES.map((option) => (
                    <option key={option}>{option}</option>
                  ))}
                </select>
              </div>
            </div>
            <Button type="submit" disabled={busy || !category || !waterClass}>
              {busy ? "Starting…" : "Start drying goal"}
            </Button>
          </form>
        )}

        {/* Said beside a signed goal too: one of these could change it. */}
        {goal && queued.count !== null && queued.count > 0 && (
          <p role="status" className="text-sm text-amber-800 dark:text-amber-200">
            {queued.count === 1
              ? "1 moisture reading is"
              : `${queued.count} moisture readings are`}{" "}
            saved on this device but not on the job yet.{" "}
            {signed
              ? "The sign-off below doesn't cover what is still on this device."
              : "Sign-off opens once they have synced."}{" "}
            If one failed, fix it under Sync failed first.
          </p>
        )}
        {goal && savingReading && (
          <p role="status" className="text-sm text-amber-800 dark:text-amber-200">
            A moisture reading is being saved.{" "}
            {signed ? "The sign-off below may not cover it." : "Sign-off opens once it is on the job."}
          </p>
        )}
        {goal && queued.failed && (
          <div role="status" className="space-y-2 text-sm text-amber-800 dark:text-amber-200">
            <p>
              This device couldn&apos;t check whether it is still holding moisture readings
              for this job, so {signed ? "the sign-off below may not cover them." : "nobody can sign off here yet."}
            </p>
            <Button type="button" variant="outline" onClick={() => void queued.look()}>
              Check again
            </Button>
          </div>
        )}

        {state === "ready" && goal && !signed && (
          <div className="space-y-3">
            <p className={mutedClass}>
              Started {day(goal.startedAt)} · {goal.targetCategory} · {goal.targetClass}
            </p>
            <p className={mutedClass}>
              Sign-off also needs at least one moisture reference reading from an
              unaffected area and one monitoring point. Mark them when you{" "}
              <Link
                href={`/dashboard/inspections/${inspectionId}/field#readings`}
                className="font-medium text-brand-harbour-700 underline dark:text-brand-harbour-400"
              >
                add a reading
              </Link>
              . Moisture marked only on the sketch isn&apos;t part of this check, so
              add it as a reading too.
            </p>
            {goal.goalAchieved && (
              <p role="status" className="text-sm text-amber-800 dark:text-amber-200">
                {goal.signOffUnproven
                  ? `Drying was signed off on ${day(goal.signedOffAt)}, before we kept a record of the readings behind it. Check the readings and sign off again before the claim can move past drying.`
                  : goal.signedOffBy
                  ? `The readings have changed since drying was signed off on ${day(goal.signedOffAt)}. It needs signing off again before the claim can move past drying.`
                  : `This goal was marked met on ${day(goal.goalAchievedAt)} without a sign-off. It needs one before the claim can move past drying.`}
              </p>
            )}
            <div className="space-y-3 rounded-lg border border-neutral-200 p-3 text-sm text-neutral-700 dark:border-slate-700 dark:text-slate-200">
              <p className="font-medium">What this sign-off covers</p>
              <EvidenceList
                title="Reference readings"
                readings={goal.evidence.filter((r) => r.kind === "reference")}
                day={moment}
              />
              <EvidenceList
                title="Points measured"
                readings={goal.evidence.filter((r) => r.kind === "point")}
                day={moment}
              >
                {(r) => (
                  <>
                    {r.replaced.length > 0 && (
                      <p>
                        Signing says this is the same point as{" "}
                        {r.replaced
                          .map((e) => `${moistureText(e.moistureLevel, e.unit)}${e.area ? ` in the ${e.area} area` : ""} read ${moment(e.recordedAt)}`)
                          .join("; ")}
                        . If it was a different spot, don&apos;t sign: read that spot again first.
                      </p>
                    )}
                    {r.later.length > 0 && (
                      <div className="mt-1 space-y-1">
                        <Label htmlFor={`${fieldId}-again-${r.id}`}>
                          Was this exact point measured again?
                        </Label>
                        <select
                          id={`${fieldId}-again-${r.id}`}
                          className={selectClass}
                          value={measuredAgain[r.id] ?? ""}
                          disabled={busy}
                          onChange={(event) => {
                            const { value } = event.target;
                            heldBy.current ??= beginCapture();
                            setConfirmed(false);
                            setResult(null);
                            setMeasuredAgain(({ [r.id]: _old, ...others }) =>
                              value ? { ...others, [r.id]: value } : others,
                            );
                          }}
                        >
                          <option value="">No, or not sure</option>
                          {goal.evidence
                            .filter(({ id }) => r.later.includes(id))
                            .map((later) => (
                              <option key={later.id} value={later.id}>
                                Yes: {readingLine(later, moment)}
                              </option>
                            ))}
                        </select>
                      </div>
                    )}
                  </>
                )}
              </EvidenceList>
            </div>
            {goal.outstanding.length > 0 && (
              <div role="status" className="text-sm text-amber-800 dark:text-amber-200">
                <p className="font-medium">Before you can sign off:</p>
                <ul className="mt-1 list-disc space-y-1 pl-5">
                  {goal.outstanding.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
            )}
            <div className="flex items-start gap-2">
              <Checkbox
                id={`${fieldId}-confirm`}
                checked={confirmed && canSign}
                disabled={busy || !canSign}
                onCheckedChange={(value) => {
                  heldBy.current = beginCapture();
                  setConfirmed(value === true);
                }}
              />
              <Label htmlFor={`${fieldId}-confirm`} className="leading-snug">
                I have checked the readings listed above. If every point is at its goal,
                record my sign-off. This cannot be undone.
              </Label>
            </div>
            <Button
              type="button"
              disabled={busy || !confirmed || !canSign}
              onClick={() =>
                void run(() => certify(goal.evidenceVersion), isSigned)
              }
            >
              {busy ? "Checking…" : "Certify drying"}
            </Button>
            {result?.status === "IN_PROGRESS" && !resultCurrent && (
              <p role="status" className="text-sm text-amber-800 dark:text-amber-200">
                Not certified. The readings have changed since that check, so check
                the latest ones and certify again.
              </p>
            )}
            {result?.status === "IN_PROGRESS" && resultCurrent && (
              <div
                role="status"
                className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-200"
              >
                <p className="font-medium">Not certified. {result.message}</p>
              </div>
            )}
          </div>
        )}

        {state === "ready" && goal && signed && (
          <p
            role="status"
            className={
              queued.count === 0
                ? "text-sm font-medium text-success"
                : "text-sm font-medium text-neutral-700 dark:text-slate-200"
            }
          >
            {(queued.failed || (queued.count ?? 0) > 0) && "Earlier sign-off, for the readings already on the job. "}
            Drying goal met on {day(goal.goalAchievedAt)}
            {goal.totalDryingDays != null && ` after ${goal.totalDryingDays} day(s)`}.
            Certified and signed off on {day(goal.signedOffAt)}.
          </p>
        )}

        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
