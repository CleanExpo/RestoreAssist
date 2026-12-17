import { SMS_JOB_TOGGLE_HINT, SMS_JOB_TOGGLE_LABEL } from "@/lib/pulse/pulse-inspection-ui-copy";
import type { TextsShown } from "@/lib/sms/texts-after-switch";

/** The job page's "Text the client too" switch: the server's answer, and why. */
export function TextClientSwitch({
  texts,
  phone,
  savedOn,
  canManage,
  saving,
  onChange,
}: {
  texts: TextsShown;
  phone?: string | null;
  /** The saved setting, which can be on while texts are refused. */
  savedOn: boolean;
  canManage: boolean;
  saving: boolean;
  onChange: (next: boolean) => void;
}) {
  const unknown = texts.on === null;
  return (
    <>
      <label className="flex items-start gap-3 cursor-pointer">
        {/* Not known is neither on nor off, so no box claims one of them. */}
        {!unknown && (
          <input
            type="checkbox"
            checked={texts.on === true}
            disabled={saving || (!texts.on && !texts.canTurnOn)}
            onChange={(e) => onChange(e.target.checked)}
            className="mt-0.5 h-4 w-4 rounded border-neutral-300 text-brand-harbour-600 focus-visible:ring-2 focus-visible:ring-brand-harbour-500"
            aria-label={SMS_JOB_TOGGLE_LABEL}
          />
        )}
        <span className="text-sm">
          <span className="font-medium text-neutral-800 dark:text-slate-200">{SMS_JOB_TOGGLE_LABEL}</span>
          {texts.reason && (
            <span className="block">{unknown ? texts.reason : `Texts are off. ${texts.reason}`}</span>
          )}
          {phone && (texts.on || texts.canTurnOn) && <span className="block">Texts go to {phone}</span>}
          <span className="block text-xs text-neutral-600 dark:text-slate-400">{SMS_JOB_TOGGLE_HINT}</span>
        </span>
      </label>
      {/* Saved as on but refused or unchecked now: without this it would start again by itself. */}
      {canManage && savedOn && !texts.on && (
        <button
          type="button"
          disabled={saving}
          onClick={() => onChange(false)}
          className="mt-2 rounded-lg border px-3 py-1.5 text-xs disabled:opacity-40"
        >
          {unknown ? "Turn texts off for this job" : "Keep texts off for this job"}
        </button>
      )}
    </>
  );
}
