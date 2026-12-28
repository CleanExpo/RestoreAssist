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
  type FailingReading,
} from "@/lib/drying-goal/client";
import { meterScale, moistureText } from "@/lib/moisture/units";
import { useQueuedReadings } from "@/lib/offline/use-queued-readings";

interface DryingGoalPanelProps {
  inspectionId: string;
  areas: ReadonlyArray<{ category: string | null; class: string | null }>;
  /** Changes when a reading is added, so the goal is read again. */
  readingsVersion?: number;
  /**
   * Names the readings the page around this panel is showing (the report's
   * evidenceVersion), or undefined when the page can't say. Nobody can sign
   * until it is the one being signed for.
   */
  shownVersion: string | undefined;
  /** Asks the page to load its readings again. */
  onOutOfDate?: () => void;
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

const share = (part: number) => `${Math.round(part * 100)}%`;

/** Enough to find the point: material, depth, floor and place on the plan. */
const pointDetail = ({
  surfaceType,
  depth,
  floor,
  mapX,
  mapY,
  unit,
}: Omit<FailingReading, "moistureLevel" | "target" | "location">) =>
  [
    surfaceType,
    depth,
    floor != null && (floor === 0 ? "ground floor" : `floor ${floor}`),
    mapX != null && mapY != null && `pin ${share(mapX)} across and ${share(mapY)} down the plan`,
    meterScale(unit),
  ]
    .filter(Boolean)
    .join(", ");

const STATUS_WORDS = {
  dry: "at goal",
  drying: "above goal",
  wet: "above goal",
  unresolved: "needs a matching reference",
} as const;

/** One group of the readings being signed for. */
function EvidenceList({
  title,
  readings,
  day,
}: {
  title: string;
  readings: AttestedReading[];
  day: (iso: string | null) => string;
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
              {r.location} ({pointDetail(r)}): {moistureText(r.moistureLevel, r.unit, r.unitAssumed)}
              {r.status && r.status !== "unresolved" && r.goal !== null &&
                `, goal ${moistureText(r.goal, r.unit)}`}
              {r.status && `, ${STATUS_WORDS[r.status]}`}. Read {day(r.recordedAt)}.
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
  shownVersion,
  onOutOfDate,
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<CertifyResult | null>(null);

  // Only the newest request may change the screen: an older, slower answer
  // could bring back a sign-off that no longer holds.
  const newest = useRef(0);
  const readingRound = useRef(0);
  const load = useCallback(async () => {
    const request = ++newest.current;
    try {
      const latest = await loadDryingGoal(inspectionId);
      if (request !== newest.current) return null;
      setGoal(latest);
      setState("ready");
      // Someone else may have signed off since this person was refused.
      if (latest && isSigned(latest)) setError(null);
      return latest;
    } catch (err) {
      if (request !== newest.current) return null;
      setError((err as Error).message);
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

  // A "still wet" list is only true of the readings it was judged on.
  const resultCurrent = result?.evidenceVersion === version;

  // Sign for what is on the page: when it shows other readings than the ones
  // the goal was judged on, ask for them once and hold the sign-off until then.
  const pageCurrent = Boolean(version) && shownVersion === version;
  const asked = useRef("");
  useEffect(() => {
    if (state !== "ready" || !version || pageCurrent) return;
    const pair = `${shownVersion} ${version}`;
    if (asked.current === pair) return;
    asked.current = pair;
    onOutOfDate?.();
  }, [onOutOfDate, pageCurrent, shownVersion, state, version]);

  // A reading still on this device isn't on the job, so nobody can sign as if
  // these were the latest. Once one arrives, both the page and the goal reload.
  const queued = useQueuedReadings(inspectionId);
  const queuedBefore = useRef<number | null>(null);
  useEffect(() => {
    // Unknown while it is being looked up: compare with the last known count.
    if (queued.count === null) return;
    const before = queuedBefore.current;
    queuedBefore.current = queued.count;
    if (before === null || queued.count >= before) return;
    if (onOutOfDate) onOutOfDate();
    else void load();
  }, [load, onOutOfDate, queued.count]);
  const canSign = pageCurrent && queued.count === 0;
  const certify = async (evidenceVersion: string) => {
    // One may have been saved on this device since the last look.
    const waiting = await queued.look();
    if (waiting !== 0) {
      setConfirmed(false);
      return;
    }
    return certifyDryingGoal(inspectionId, evidenceVersion);
  };

  // A tick was given for the readings shown at the time.
  useEffect(() => setConfirmed(false), [version]);

  // Readings can be added in another tab or by someone else, so look again
  // when the person comes back, and don't show an old sign-off meanwhile.
  useEffect(() => {
    const lookAgain = async () => {
      if (document.visibilityState === "hidden" || busy || state !== "ready") return;
      if (signed) setState("loading");
      const latest = await load();
      // With no goal there is no version to compare the page's readings with,
      // so ask for them again: another tab may have added a wet one.
      if (!latest) onOutOfDate?.();
    };
    const onReturn = () => void lookAgain();
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [busy, load, onOutOfDate, signed, state]);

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
                href={`/dashboard/inspections/${inspectionId}?tab=moisture`}
                className="font-medium text-brand-harbour-700 underline dark:text-brand-harbour-400"
              >
                add a reading
              </Link>
              .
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
                day={day}
              />
              <EvidenceList
                title="Latest reading of each point"
                readings={goal.evidence.filter((r) => r.kind === "point")}
                day={day}
              />
            </div>
            <div className="flex items-start gap-2">
              <Checkbox
                id={`${fieldId}-confirm`}
                checked={confirmed && canSign}
                disabled={!canSign}
                onCheckedChange={(value) => setConfirmed(value === true)}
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
                {result.failingReadings.length > 0 && (
                  <ul className="mt-2 list-disc space-y-1 pl-5">
                    {result.failingReadings.map((reading, index) => (
                      <li key={`${reading.location}-${index}`}>
                        {reading.location} ({pointDetail(reading)}):{" "}
                        {moistureText(reading.moistureLevel, reading.unit, reading.unitAssumed)}, goal{" "}
                        {moistureText(reading.target, reading.unit)}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}

        {state === "ready" && goal && !pageCurrent && (
          <div role="status" className="space-y-2 text-sm text-amber-800 dark:text-amber-200">
            <p>
              The readings on this page are out of date. The sign-off shows once the
              latest ones are showing.
            </p>
            <Button type="button" variant="outline" onClick={onOutOfDate}>
              Show the latest readings
            </Button>
          </div>
        )}

        {state === "ready" && goal && signed && pageCurrent && (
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
