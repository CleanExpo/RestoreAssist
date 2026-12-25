"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { isIosShellUserAgent, shouldHideBillingUI } from "@/lib/capacitor";
import { CTA_PRIMARY, FONT_DISPLAY } from "@/components/landing/home/motion";
import { TRIAL_ENTRY_PATH } from "@/lib/agent/trial-link";
import { CARSI_ORIGIN } from "@/lib/carsi/training-links";
import { PRICING_CONFIG } from "@/lib/pricing";

// Platform and hydration are stable for the lifetime of this document.
const subscribe = () => () => {};
const serverSnapshot = () => false;
const interactiveSnapshot = () => true;

function inIosShell() {
  // The injected bridge predates the user-agent token on older installations.
  try {
    const bridge = (window as Window & { Capacitor?: { getPlatform?: () => string } }).Capacitor;
    if (bridge?.getPlatform?.() === "ios") return true;
  } catch {
    // A partially initialised native bridge must not prevent the other checks.
  }
  try {
    return shouldHideBillingUI();
  } catch {
    const agent = navigator.userAgent;
    return isIosShellUserAgent(agent) || /capacitor.*ios|ios.*capacitor/i.test(agent);
  }
}

/** Client navigation keeps the root layout, so its launch script does not run again. */
export function ReportCheckEntry({ children }: { children: ReactNode }) {
  const router = useRouter();
  const hidden = useSyncExternalStore(subscribe, inIosShell, serverSnapshot);
  useEffect(() => {
    if (hidden) router.replace("/login");
  }, [hidden, router]);
  return hidden ? null : children;
}

const questions = [
  {
    id: "reading",
    label: "Could someone repeat the reading in the same spot?",
    action: "Link the spot to a photo. Add the date, meter, material, reading, units and who took it.",
  },
  {
    id: "limits",
    label: "Does the note say what you couldn’t check and why?",
    action: "Name each inaccessible area and the reason. Leave its condition open until someone checks it.",
  },
  {
    id: "follow-up",
    label: "Can the customer tell who will call next and when?",
    action: "Give the next task an owner. Write down when they will update the customer.",
  },
] as const;
const options = ["Yes", "Missing", "Need help"] as const;
type Answers = Partial<Record<typeof questions[number]["id"], typeof options[number]>>;

// Release after the public CARSI pathway is live. Only campaign labels leave this page.
const learning = `${CARSI_ORIGIN}/pathway?utm_source=restoreassist&utm_medium=referral&utm_campaign=perspective_to_purchase&utm_content=report_proof`;

export function ReportCheck() {
  const ready = useSyncExternalStore(subscribe, interactiveSnapshot, serverSnapshot);
  const [answers, setAnswers] = useState<Answers>({});
  const firstChoice = useRef<HTMLInputElement>(null);
  const count = Object.keys(answers).length;
  const complete = count === questions.length;
  const gaps = questions.filter(({ id }) => answers[id] !== "Yes");
  const wantsHelp = Object.values(answers).includes("Need help");
  return (
    <div className="grid items-start gap-6 lg:grid-cols-[3fr_2fr]">
      <div className="divide-y divide-slate-200 rounded-2xl bg-white px-5 shadow-sm sm:px-8">
        {!ready && (
          <p className="py-4 text-sm">
            The check needs JavaScript. You can select answers once it loads.
          </p>
        )}
        {questions.map(({ id, label }, index) => (
          <div key={id} className="py-6">
            <fieldset disabled={!ready}>
              <legend className="mb-4 font-semibold">{index + 1}. {label}</legend>
              <div className="flex flex-wrap gap-2">
                {options.map((option, i) => (
                  <label key={option} className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border border-slate-300 px-3 text-sm font-medium motion-safe:transition-colors has-[:checked]:border-brand-harbour has-[:checked]:bg-blue-50 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2">
                    <input type="radio" name={id} value={option}
                      ref={index === 0 && i === 0 ? firstChoice : undefined}
                      className="size-4 accent-brand-harbour"
                      checked={answers[id] === option}
                      onChange={() => setAnswers(prev => ({ ...prev, [id]: option }))} />
                    {option}
                  </label>
                ))}
              </div>
            </fieldset>
          </div>
        ))}
      </div>
      <div className="rounded-2xl border border-slate-300 bg-white p-6 sm:p-8">
        <div role="status" aria-atomic="true">
          <p className="text-sm font-semibold text-brand-harbour">{count} of {questions.length} answered</p>
          <h3 className={`${FONT_DISPLAY} mb-3 mt-2 text-2xl font-semibold`}>
            {!complete ? "Your next steps" : gaps.length ? "Before you send it" : "Try a second read"}
          </h3>
          {!complete ? (
            <p>Answer all three questions to see what you can improve. Choose “Need help” for training options.</p>
          ) : gaps.length ? (
            <ul className="list-disc space-y-3 pl-5">{gaps.map(({id, action}) => <li key={id}>{action}</li>)}</ul>
          ) : (
            <p>Ask a second technician to find the test spot, explain the limits and name the next person to call using only your note.</p>
          )}
          {complete && wantsHelp && (
            <p className="mt-4">A CARSI training link is available below the trial.</p>
          )}
        </div>
        {complete && (
          <div className="mt-6 border-t border-slate-200 pt-5 motion-safe:animate-in motion-safe:fade-in">
            <p className="mb-4">Try this kitchen job in RestoreAssist. Attach a photo, record the reading and review the draft before sharing it.</p>
            <a href={`${TRIAL_ENTRY_PATH}?ref=report_check`} className={`${CTA_PRIMARY} motion-reduce:transition-none`}>
              Start a {PRICING_CONFIG.free.trialDays}-day free trial
            </a>
            {wantsHelp && (
              <a href={learning} referrerPolicy="no-referrer" className="mt-5 block font-semibold text-brand-harbour underline underline-offset-4">
                Explore training with CARSI
              </a>
            )}
          </div>
        )}
        {count > 0 && (
          <button type="button" className="mt-4 min-h-11 text-sm font-semibold underline underline-offset-4"
            onClick={() => { setAnswers({}); firstChoice.current?.focus(); }}>
            Start again
          </button>
        )}
      </div>
    </div>
  );
}
