"use client";

// RA-8798: the job's SWMS (Safe Work Method Statement) panel.
//
// The Claims page step "Attest stabilisation" needs a signed SWMS. This is
// the screen that makes, shows and signs one. Every call goes through the
// browser owner (lib/swms/client.ts); this file sends nothing itself.
//
// Brand: navy header, shadcn/ui primitives only (same as the make-safe list).

import { useCallback, useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import {
  readSwms,
  saveSwms,
  signSwms,
  type SwmsCallResult,
} from "@/lib/swms/client";
import { SWMS_PANEL_ANCHOR } from "@/lib/swms/panel-anchor";
import type { SwmsView } from "@/lib/swms/swms-view";

const RISK_CLASS: Record<string, string> = {
  HIGH: "bg-red-600 text-white hover:bg-red-600",
  MEDIUM: "bg-amber-500 text-white hover:bg-amber-500",
  LOW: "bg-slate-500 text-white hover:bg-slate-500",
};

function statusOf(view: SwmsView): { label: string; className: string } {
  if (!view.exists) {
    return {
      label: "Not created",
      className: "bg-slate-500 text-white hover:bg-slate-500",
    };
  }
  if (view.signedAt) {
    return {
      label: "Signed",
      className: "bg-green-600 text-white hover:bg-green-600",
    };
  }
  return {
    label: "Not signed",
    className: "bg-amber-500 text-white hover:bg-amber-500",
  };
}

/** One panel for each job: nothing carries over from another job. */
export function SwmsPanel({ inspectionId }: { inspectionId: string }) {
  return <SwmsJobPanel key={inspectionId} inspectionId={inspectionId} />;
}

/**
 * What the last read of this job gave. One value, so an old SWMS can never
 * stay on screen beside a failed reload.
 */
type Loaded =
  | { state: "loading" }
  | { state: "failed"; message: string }
  | { state: "ready"; view: SwmsView };

function SwmsJobPanel({ inspectionId }: { inspectionId: string }) {
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const view = loaded.state === "ready" ? loaded.view : null;
  // Only the answer to the newest request is shown.
  const newest = useRef(0);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The revision the person ticked "I have read" on, never a bare yes/no: a
  // reload that brings different text (after a refusal, or another job) must
  // not arrive already ticked.
  const [readRevision, setReadRevision] = useState<string | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const scrolled = useRef(false);

  const load = useCallback(async () => {
    const mine = ++newest.current;
    const result = await readSwms(inspectionId);
    if (mine !== newest.current) return;
    setLoaded(
      result.ok
        ? { state: "ready", view: result.view }
        : { state: "failed", message: result.message },
    );
  }, [inspectionId]);

  useEffect(() => {
    void load();
  }, [load]);

  // The Claims page links here with #swms. The panel loads after the page,
  // so the browser's own jump has nothing to land on; do it once it exists.
  useEffect(() => {
    if (scrolled.current || !view || typeof window === "undefined") return;
    if (window.location.hash !== `#${SWMS_PANEL_ANCHOR}`) return;
    scrolled.current = true;
    sectionRef.current?.scrollIntoView?.({ block: "start" });
  }, [view]);

  const run = async (action: () => Promise<SwmsCallResult>) => {
    setBusy(true);
    setActionError(null);
    const mine = ++newest.current;
    const result = await action();
    if (mine === newest.current) {
      if (result.ok) {
        setLoaded({ state: "ready", view: result.view });
      } else {
        setActionError(result.message);
        // A refusal usually means the SWMS changed: show what is saved now.
        if (result.status === 409) await load();
      }
    }
    setBusy(false);
  };

  if (loaded.state === "failed") {
    return (
      <div
        id={SWMS_PANEL_ANCHOR}
        role="alert"
        className="rounded-lg border border-destructive p-4 text-sm text-destructive space-y-2"
      >
        {actionError ? <p>{actionError}</p> : null}
        <p>Could not load the SWMS: {loaded.message}</p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            setActionError(null);
            setLoaded({ state: "loading" });
            void load();
          }}
        >
          Try again
        </Button>
      </div>
    );
  }

  if (!view) {
    return (
      <div
        id={SWMS_PANEL_ANCHOR}
        aria-busy="true"
        aria-label="Loading the SWMS"
        className="rounded-lg border p-4 animate-pulse"
      >
        <div className="h-6 bg-muted rounded w-64 mb-4" />
        <div className="h-10 bg-muted rounded mb-2" />
        <div className="h-10 bg-muted rounded" />
      </div>
    );
  }

  const status = statusOf(view);
  const signed = view.signedAt !== null;
  const revision = view.revision;
  const canSignNow =
    view.exists && !signed && !view.unreadable && !view.outOfDate && revision;
  const haveRead = revision !== null && readRevision === revision;

  return (
    <section
      id={SWMS_PANEL_ANCHOR}
      ref={sectionRef}
      aria-label="Safe Work Method Statement"
      className="rounded-lg border overflow-hidden scroll-mt-24"
    >
      <div
        className="flex items-center justify-between gap-3 px-4 py-3"
        style={{ backgroundColor: "var(--color-brand-navy)" }}
      >
        <div>
          <h2 className="text-base font-semibold text-white">
            Safe Work Method Statement (SWMS)
          </h2>
          <p className="text-xs text-white/70 mt-0.5">
            The Claims page step &quot;Attest stabilisation&quot; needs this
            signed.
          </p>
        </div>
        <Badge className={status.className} aria-label={`SWMS status: ${status.label}`}>
          {status.label}
        </Badge>
      </div>

      <div className="p-4 space-y-4">
        {!view.exists ? (
          <div className="space-y-3">
            <p className="text-sm">
              This job has no SWMS yet. Create one from the hazards recorded on
              this job, read it, then sign it.
            </p>
            {view.canEdit ? (
              <Button type="button" disabled={busy} onClick={() => void run(() => saveSwms(inspectionId))}>
                {busy ? "Creating..." : "Create SWMS"}
              </Button>
            ) : (
              <p className="text-sm text-muted-foreground">
                The job&apos;s owner or its assigned technician can create it.
              </p>
            )}
          </div>
        ) : null}

        {view.exists && view.unreadable ? (
          <p className="text-sm" role="status">
            The saved SWMS is in an older format and cannot be shown here.
          </p>
        ) : null}

        {view.draft ? (
          <div className="space-y-3">
            <ul className="divide-y rounded-md border" aria-label="Hazards and controls">
              {view.draft.hazards.map((hazard) => (
                <li key={hazard.category} className="p-3 space-y-2">
                  <div className="flex items-start justify-between gap-3">
                    <p className="text-sm font-medium">{hazard.description}</p>
                    <Badge
                      className={RISK_CLASS[hazard.riskLevel] ?? RISK_CLASS.LOW}
                      aria-label={`Risk level: ${hazard.riskLevel}`}
                    >
                      {hazard.riskLevel}
                    </Badge>
                  </div>
                  <ul className="list-disc pl-5 text-sm space-y-1">
                    {hazard.controls.map((control) => (
                      <li key={control}>{control}</li>
                    ))}
                  </ul>
                  <p className="text-xs text-muted-foreground">
                    {hazard.clauseRefs.join(" · ")}
                  </p>
                </li>
              ))}
            </ul>
            {view.draft.stateWhsRefs.length > 0 ? (
              <p className="text-xs text-muted-foreground">
                Work health and safety law: {view.draft.stateWhsRefs.join(" · ")}
              </p>
            ) : null}
            <p className="text-xs text-muted-foreground">
              Signatures the document asks for on site:{" "}
              {view.draft.signatoriesRequired.join(", ")}
            </p>
          </div>
        ) : null}

        {signed && view.signedAt ? (
          <p className="text-sm font-medium" role="status">
            Signed by {view.signedByName ?? "A team member"} on{" "}
            {view.signedAtLabel ?? view.signedAt}.
          </p>
        ) : null}

        {view.exists && view.outOfDate ? (
          <div
            role="status"
            className="rounded-md border border-amber-500 bg-amber-50 p-3 text-sm text-amber-950 space-y-2"
          >
            {signed ? (
              <p>
                The job&apos;s hazards have changed since this SWMS was signed.
                Make a new revision and sign it again. The old signature is kept
                in the job&apos;s audit log.
              </p>
            ) : (
              <p>
                The job&apos;s hazards have changed since this SWMS was made.
                Update it before signing.
              </p>
            )}
            {view.canEdit && revision ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() =>
                  void run(() =>
                    saveSwms(
                      inspectionId,
                      signed ? { replaceSignedRevision: revision } : {},
                    ),
                  )
                }
              >
                {signed ? "Make new revision" : "Update SWMS"}
              </Button>
            ) : null}
          </div>
        ) : null}

        {canSignNow && view.canSign ? (
          <div className="space-y-3 rounded-md border p-3">
            <div className="flex items-start gap-3">
              <Checkbox
                id={`swms-read-${inspectionId}`}
                checked={haveRead}
                onCheckedChange={(checked) =>
                  setReadRevision(checked === true ? revision : null)
                }
              />
              <Label htmlFor={`swms-read-${inspectionId}`} className="text-sm leading-snug">
                I have read every hazard and control above, and I will work to
                them on this job.
              </Label>
            </div>
            <Button
              type="button"
              disabled={busy || !haveRead}
              onClick={() => void run(() => signSwms(inspectionId, revision))}
            >
              {busy ? "Signing..." : "Sign SWMS"}
            </Button>
          </div>
        ) : null}

        {canSignNow && !view.canSign ? (
          <p className="text-sm text-muted-foreground">
            You can read this SWMS but not sign it. The job&apos;s owner or its
            assigned technician signs it. A junior technician cannot.
          </p>
        ) : null}

        {actionError ? (
          <p role="alert" className="text-sm text-destructive">
            {actionError}
          </p>
        ) : null}
      </div>
    </section>
  );
}
