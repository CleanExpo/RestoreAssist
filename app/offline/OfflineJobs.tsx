"use client";

/**
 * Gap 2 (17/12/2026) — open an EXISTING job with no signal.
 *
 * Lists the jobs this device kept for the account it may act for
 * (lib/offline/job-pack.ts), shows the job's address, status and latest
 * readings, and saves new moisture readings to the device queue
 * (queueOfflineReading). Nothing is sent from here: readings go once the
 * account is verified online again, and the count of waiting saves is shown.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  OFFLINE_CONTEXT_EVENT,
  resolveOfflineActor,
  type OfflineOwner,
} from "@/lib/offline/account-boundary";
import { sameOfflineOwner } from "@/lib/offline/ownership";
import { afterDeviceIdentity } from "@/lib/offline/device-identity";
import { listJobPacks, type JobPack } from "@/lib/offline/job-pack";
import { countQueuedForOwner, countStoppedForOwner, queueOfflineReading } from "@/lib/nir-sync-queue";
import { moistureText } from "@/lib/moisture/units";
import { SYNC_QUEUE_CHANGED_EVENT } from "@/lib/offline/sync-status-event";

const MATERIALS = [
  { value: "plasterboard", label: "Plasterboard" },
  { value: "timber", label: "Timber" },
  { value: "concrete", label: "Concrete" },
  { value: "carpet", label: "Carpet" },
  { value: "fibre_cement", label: "FC sheet" },
];

const field =
  "w-full rounded-lg border border-white/15 bg-slate-900 px-3 py-3 text-base text-white placeholder:text-slate-500 focus:border-brand-harbour-400 focus:outline-none";

export function OfflineJobs() {
  const [owner, setOwner] = useState<OfflineOwner | null>(null);
  const [packs, setPacks] = useState<{ pack: JobPack; fetchedAt: string }[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(0);
  const [stopped, setStopped] = useState(0);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const latest = useRef(0);
  const ownerRef = useRef<OfflineOwner | null>(null);

  const show = useCallback(async (run: number) => {
    const actor = await resolveOfflineActor();
    if (run !== latest.current) return;
    // Another account on this device sees nothing of the previous one's jobs.
    if (!sameOfflineOwner(ownerRef.current, actor)) setOpenId(null);
    ownerRef.current = actor;
    setOwner(actor);
    const rows = actor ? await listJobPacks(actor) : [];
    if (run !== latest.current) return;
    setPacks(rows);
  }, []);

  const refresh = useCallback(async () => {
    const run = ++latest.current;
    // With a signal, the server says first who this device is for: a session
    // that has ended shows nothing.
    await afterDeviceIdentity(() => run === latest.current, () => show(run));
  }, [show]);

  useEffect(() => {
    void refresh();
    const onChange = () => void refresh();
    window.addEventListener("online", onChange);
    window.addEventListener(OFFLINE_CONTEXT_EVENT, onChange);
    return () => {
      window.removeEventListener("online", onChange);
      window.removeEventListener(OFFLINE_CONTEXT_EVENT, onChange);
    };
  }, [refresh]);

  const open = packs.find((p) => p.pack.id === openId)?.pack ?? null;

  useEffect(() => {
    if (!open || !owner) return;
    const count = () => {
      countQueuedForOwner(owner, open.id).then(setWaiting).catch(() => setWaiting(0));
      countStoppedForOwner(owner, open.id).then(setStopped).catch(() => setStopped(0));
    };
    count();
    window.addEventListener(SYNC_QUEUE_CHANGED_EVENT, count);
    return () => window.removeEventListener(SYNC_QUEUE_CHANGED_EVENT, count);
  }, [open, owner]);

  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!open || !owner || busy) return;
    // Kept now: the event no longer has it once something has been awaited.
    const formElement = e.currentTarget;
    const form = new FormData(formElement);
    const location = String(form.get("location") ?? "").trim();
    // Left empty is not a reading of 0: that would say the material is dry.
    const typed = String(form.get("moistureLevel") ?? "").trim();
    const moistureLevel = Number(typed);
    if (!location || !typed || !Number.isFinite(moistureLevel) || moistureLevel < 0 || moistureLevel > 100) {
      setMessage("Enter a location and a reading from 0 to 100.");
      return;
    }
    // The same wall reads differently on each scale, and a wrong one is compared
    // with the wrong dry figure.
    const scale = String(form.get("scale") ?? "");
    if (!scale) {
      setMessage("Choose the scale the meter was on.");
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await queueOfflineReading({
        inspectionId: open.id,
        openedFor: owner,
        payload: {
          location,
          surfaceType: String(form.get("surfaceType") ?? "plasterboard"),
          moistureLevel,
          depth: "Surface",
          ...(scale === "UNKNOWN" ? {} : { unit: scale }),
          isBaseline: false,
          isMonitoringPoint: false,
        },
      });
      formElement.reset();
      // One meter does the whole visit.
      (formElement.elements.namedItem("scale") as HTMLSelectElement).value = scale;
      setWaiting(await countQueuedForOwner(owner, open.id));
      setMessage("Saved on this device. It will be sent when you are back online and signed in.");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "The reading was not saved.");
    } finally {
      setBusy(false);
    }
  };

  if (!owner || packs.length === 0) return null;

  if (!open) {
    return (
      <section className="mt-10 w-full text-left" aria-labelledby="offline-jobs-heading">
        <h2 id="offline-jobs-heading" className="text-lg font-semibold text-white mb-3">
          Your jobs on this device
        </h2>
        <ul className="space-y-2">
          {packs.map(({ pack, fetchedAt }) => (
            <li key={pack.id}>
              <button
                type="button"
                onClick={() => {
                  setMessage(null);
                  setOpenId(pack.id);
                }}
                className="w-full rounded-lg border border-white/10 bg-slate-900 px-4 py-3 text-left text-white hover:border-brand-harbour-400"
              >
                <span className="block font-medium">{pack.propertyAddress}</span>
                <span className="block text-sm text-slate-400">
                  {pack.inspectionNumber} · saved {new Date(fetchedAt).toLocaleString("en-AU")}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </section>
    );
  }

  return (
    <section className="mt-10 w-full text-left" aria-labelledby="offline-job-heading">
      <button type="button" onClick={() => setOpenId(null)} className="text-sm text-slate-400 underline mb-3">
        Back to your jobs
      </button>
      <h2 id="offline-job-heading" className="text-lg font-semibold text-white">
        {open.propertyAddress}
      </h2>
      <p className="text-sm text-slate-400 mb-4">
        {open.inspectionNumber} · {waiting} {waiting === 1 ? "save" : "saves"} waiting to send
      </p>
      {stopped > 0 && (
        <p role="alert" className="text-sm text-amber-300 mb-4">
          {stopped} {stopped === 1 ? "save needs" : "saves need"} checking and {stopped === 1 ? "is" : "are"} still on this
          device. Don&apos;t enter {stopped === 1 ? "it" : "them"} again yet: open Field Mode with a signal to see why.
        </p>
      )}

      <form method="post" noValidate onSubmit={save} className="space-y-3">
        <label className="block text-sm text-slate-300">
          Location
          <input name="location" list="offline-job-locations" required className={field} />
        </label>
        <datalist id="offline-job-locations">
          {open.locations.map((l) => (
            <option key={l} value={l} />
          ))}
        </datalist>
        <label className="block text-sm text-slate-300">
          Material
          <select name="surfaceType" className={field} defaultValue="plasterboard">
            {MATERIALS.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-sm text-slate-300">
          Scale on the meter
          <select name="scale" required className={field} defaultValue="">
            <option value="" disabled>
              Choose one
            </option>
            <option value="PERCENT_MC">% MC</option>
            <option value="WME">WME</option>
            <option value="UNKNOWN">Not sure</option>
          </select>
        </label>
        <label className="block text-sm text-slate-300">
          Reading
          <input name="moistureLevel" type="number" inputMode="decimal" min={0} max={100} step="0.1" required className={field} />
        </label>
        <button
          type="submit"
          disabled={busy}
          className="w-full rounded-lg bg-brand-harbour-500 px-4 py-3 font-medium text-white disabled:opacity-50"
        >
          Save reading on this device
        </button>
        {message && (
          <p role="status" className="text-sm text-slate-300">
            {message}
          </p>
        )}
      </form>

      {open.recentReadings.length > 0 && (
        <div className="mt-6">
          <h3 className="text-sm font-semibold text-slate-300 mb-2">Latest readings (when saved)</h3>
          <ul className="text-sm text-slate-400 space-y-1">
            {open.recentReadings.map((r, i) => (
              <li key={`${r.location}-${r.recordedAt}-${i}`}>
                {r.location}: {moistureText(r.moistureLevel, r.unit)} ({r.surfaceType})
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
