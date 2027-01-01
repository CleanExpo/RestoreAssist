"use client";

import { useCallback, useEffect, useState } from "react";
import toast from "react-hot-toast";
import type { MetrePoint } from "@/lib/property/outline/geometry";
import { UNDERLAY_RIGHTS_STATEMENT } from "@/lib/sketch/underlay-attestation";

export interface StoredOutline {
  source: string;
  attribution: string;
  label: string;
  outlineMetres: MetrePoint[];
  footprintAreaM2: number | null;
  estimatedFloors: number | null;
}

interface ClientPlan {
  id: string;
  consentGivenByName: string;
  consentGivenAt: string;
  usedAt: string | null;
}

export interface UsedClientPlan {
  imageUrl: string;
  referenceId: string;
  floorNumber: number;
}

interface Props {
  inspectionId: string;
  floorNumber: number;
  onAddOutline: (outline: StoredOutline) => void;
  /** Applies the plan as a hidden reference, then reads it into rooms. */
  onUseClientPlan: (
    plan: UsedClientPlan,
    contentSha256: string,
  ) => Promise<void>;
  className?: string;
}

const failureText = async (res: Response, fallback: string) => {
  const body = (await res.json().catch(() => null)) as {
    error?: { message?: string } | string;
  } | null;
  const msg =
    typeof body?.error === "string" ? body.error : body?.error?.message;
  return msg || fallback;
};

/**
 * "Redraw as rooms": bring in a free starting point and turn it into our own
 * sketch. The phone scan lives on the dock toolbar (Scan room).
 */
export function RedrawFromSourcesPanel({
  inspectionId,
  floorNumber,
  onAddOutline,
  onUseClientPlan,
  className,
}: Props) {
  const [outline, setOutline] = useState<StoredOutline | null>(null);
  const [plans, setPlans] = useState<ClientPlan[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [attested, setAttested] = useState(false);
  // Nothing is fetched until the technician opens the panel.
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    let live = true;
    void (async () => {
      const [o, p] = await Promise.all([
        fetch(`/api/inspections/${inspectionId}/property-outline`).catch(
          () => null,
        ),
        fetch(`/api/inspections/${inspectionId}/client-plans`).catch(
          () => null,
        ),
      ]);
      if (!live) return;
      if (o?.ok)
        setOutline(((await o.json()) as { data: StoredOutline | null }).data);
      if (p?.ok) setPlans(((await p.json()) as { data: ClientPlan[] }).data);
    })();
    return () => {
      live = false;
    };
  }, [inspectionId, open]);

  const lookUp = useCallback(
    async (useDevice: boolean) => {
      setBusy("outline");
      try {
        let body = {};
        if (
          useDevice &&
          typeof navigator !== "undefined" &&
          navigator.geolocation
        ) {
          const pos = await new Promise<GeolocationPosition>(
            (resolve, reject) =>
              navigator.geolocation.getCurrentPosition(resolve, reject, {
                enableHighAccuracy: true,
                timeout: 15_000,
              }),
          );
          body = {
            latitude: pos.coords.latitude,
            longitude: pos.coords.longitude,
          };
        }
        const res = await fetch(
          `/api/inspections/${inspectionId}/property-outline`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
        );
        if (!res.ok) {
          toast.error(
            await failureText(
              res,
              "Couldn't find an outline for this address.",
            ),
          );
          return;
        }
        const found = ((await res.json()) as { data: StoredOutline }).data;
        setOutline(found);
        onAddOutline(found);
      } catch {
        toast.error(
          "Couldn't get your location. Check location access, or look up by address.",
        );
      } finally {
        setBusy(null);
      }
    },
    [inspectionId, onAddOutline],
  );

  const applyPlan = useCallback(
    async (planId: string) => {
      setBusy(planId);
      try {
        const res = await fetch(
          `/api/inspections/${inspectionId}/client-plans`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              submissionId: planId,
              floorNumber,
              holdsRights: attested,
              compliesWithSourceTerms: attested,
            }),
          },
        );
        if (!res.ok) {
          toast.error(await failureText(res, "Couldn't use that plan."));
          return;
        }
        const data = (await res.json()) as {
          data: UsedClientPlan & {
            referenceId: string;
            contentSha256?: string;
          };
        };
        await onUseClientPlan(data.data, data.data.contentSha256 ?? "");
        setPlans((prev) =>
          prev.map((p) =>
            p.id === planId ? { ...p, usedAt: new Date().toISOString() } : p,
          ),
        );
      } finally {
        setBusy(null);
      }
    },
    [inspectionId, floorNumber, onUseClientPlan, attested],
  );

  return (
    <section
      className={`space-y-3 text-white/85 ${open ? "basis-full" : ""} ${className ?? ""}`}
      aria-label="Redraw as rooms"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="text-sm font-semibold text-white"
      >
        {open
          ? "Hide redraw options"
          : "Start from an outline or the homeowner's plan"}
      </button>
      {open && (
        <>
          <div>
            <h3 className="text-sm font-semibold text-white">
              Redraw as rooms
            </h3>
            <p className="text-xs text-white/60">
              Start from a free source and RestoreAssist redraws it as your own
              plan. Confirm walls and measurements on site. To scan rooms, use
              Scan room on the toolbar.
            </p>
          </div>

          <div className="space-y-2 rounded-lg border border-white/10 p-3">
            <p className="text-xs font-medium text-white">
              Building outline from the address
            </p>
            {outline ? (
              <>
                <p className="text-xs text-white/60">
                  {outline.label}
                  {outline.footprintAreaM2
                    ? `, about ${Math.round(outline.footprintAreaM2)} m² footprint`
                    : ""}
                  . {outline.attribution}
                </p>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => onAddOutline(outline)}
                  className="min-h-10 rounded-lg border border-white/20 bg-white/10 px-3 text-xs"
                >
                  Draw outline as external walls
                </button>
              </>
            ) : (
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void lookUp(false)}
                  className="min-h-10 rounded-lg border border-white/20 bg-white/10 px-3 text-xs"
                >
                  {busy === "outline" ? "Looking up…" : "Look up this property"}
                </button>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void lookUp(true)}
                  className="min-h-10 rounded-lg border border-white/20 bg-white/10 px-3 text-xs"
                >
                  Use my location (on site)
                </button>
              </div>
            )}
          </div>

          {plans.length > 0 && (
            <div className="space-y-2 rounded-lg border border-white/10 p-3">
              <p className="text-xs font-medium text-white">
                Homeowner&apos;s plans
              </p>
              <label className="flex items-start gap-2 text-xs text-white/70">
                <input
                  type="checkbox"
                  checked={attested}
                  onChange={(e) => setAttested(e.target.checked)}
                  className="mt-0.5"
                />
                <span>{UNDERLAY_RIGHTS_STATEMENT}</span>
              </label>
              {plans.map((plan) => (
                <div
                  key={plan.id}
                  className="flex items-center justify-between gap-2 text-xs"
                >
                  <span className="text-white/60">
                    Shared by {plan.consentGivenByName},{" "}
                    {new Date(plan.consentGivenAt).toLocaleDateString("en-AU")},
                    with consent
                    {plan.usedAt ? " (used)" : ""}
                  </span>
                  <button
                    type="button"
                    disabled={busy !== null || !attested}
                    onClick={() => void applyPlan(plan.id)}
                    className="min-h-10 rounded-lg border border-white/20 bg-white/10 px-3"
                  >
                    {busy === plan.id ? "Reading…" : "Redraw as rooms"}
                  </button>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
