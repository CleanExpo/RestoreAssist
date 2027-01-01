'use client';
import { useEffect, useState } from 'react';
import { useSession } from 'next-auth/react';
import { activationErrorMessage } from '@/lib/setup/activation-error';
import { RAIcon } from '@/components/brand/RAIcon';
import { useSetupStore, type SetupOrganization } from './store';
import { BusinessDetailsCard } from './BusinessDetailsCard';
import { BrandCard } from './BrandCard';
import { PricingCard } from './PricingCard';
import { IntegrationsCard } from './IntegrationsCard';
import { FeatureHealthCard } from './FeatureHealthCard';
import { VideoExplainer } from './VideoExplainer';
import { WelcomeOverview } from './WelcomeOverview';
import { AiKeyCard } from './AiKeyCard';
import { BusinessEmailCard } from '@/components/settings/BusinessEmailCard';
import { AddonCardDeck } from '@/components/addons/AddonCardDeck';
import { SimpleWalkthrough } from '@/components/addons/SimpleWalkthrough';
import { WIZARD_STEPS } from '@/lib/setup/wizard-steps';
import { SetupStepper, type SetupStepperItem } from './SetupStepper';
import {
  SETUP_AI_KEY_OPTIONAL_HINT,
  SETUP_AI_KEY_OPTIONAL_TITLE,
  SETUP_AI_KEY_REQUIRED_TITLE,
  TRIAL_AI_KEY_TITLE,
} from '@/lib/signup-pricing-honesty';

type SectionKey = 'businessDetails' | 'branding' | 'pricing' | 'storage' | 'integrations';

function jobKindToSectionKey(kind: 'ABR' | 'WEBSITE' | 'PRICING'): SectionKey {
  if (kind === 'ABR') return 'businessDetails';
  if (kind === 'WEBSITE') return 'branding';
  return 'pricing';
}

function jobStatusToHydrationState(status: string): 'pending' | 'running' | 'ready' | 'error' | 'manual' {
  const s = status.toLowerCase();
  if (s === 'ready' || s === 'error' || s === 'manual' || s === 'running') return s as 'ready' | 'error' | 'manual' | 'running';
  return 'pending';
}

interface InitialPayload extends SetupOrganization {
  hydrationJobs: Array<{ kind: 'ABR' | 'WEBSITE' | 'PRICING'; status: string }>;
}

/** RA-8466: how the owner came back from an add-on checkout started here. */
export type SetupCheckoutReturn = 'done' | 'cancelled' | null;

export const CHECKOUT_CANCELLED_NOTICE =
  'You left the checkout before paying, so nothing was bought. Carry on with setup, or try the pack again.';
export const CHECKOUT_DONE_NOTICE =
  'Thanks. Your pack shows as switched on below once payment is confirmed. Carry on with setup.';

const stepIndex = (key: string) => WIZARD_STEPS.findIndex((s) => s.key === key);

export function SetupShell({
  initial,
  checkoutReturn = null,
}: {
  initial: InitialPayload;
  checkoutReturn?: SetupCheckoutReturn;
}) {
  const setOrg = useSetupStore((s) => s.setOrg);
  const setSectionStatus = useSetupStore((s) => s.setSectionStatus);
  const setSectionError = useSetupStore((s) => s.setSectionError);
  const org = useSetupStore((s) => s.org);
  const { update: refreshSession } = useSession();

  // J-05: a returning business reopens on its first unfinished step, read
  // from the server's data because the store is only filled after mount. A
  // business that has entered nothing yet still starts at Welcome. It never
  // reopens on the finish step: whether the AI key is required is only known
  // after /api/onboarding/status answers, so the Finish button must not be on
  // screen before then. Indexes follow the `steps` array below.
  const [resumeIndex] = useState(() => {
    const id = initial.country === 'NZ' ? initial.nzbn : initial.abn;
    const started = !!(initial.legalName || id || initial.logoUrl || initial.primaryColor || initial.pricingConfig);
    if (!started) return 0;
    if (!(initial.legalName && id && initial.state && initial.timezone)) return stepIndex('business');
    // RA-8466: back from a checkout started on the Field Add-Ons step, so
    // reopen that step rather than an earlier optional one.
    if (checkoutReturn) return stepIndex('add_ons');
    if (!(initial.logoUrl || initial.primaryColor)) return stepIndex('branding');
    if (!initial.pricingConfig) return stepIndex('pricing');
    // RA-8271: Field Add-Ons follows Pricing, so a returning business sees the
    // packs before it reaches Integrations and the finish.
    return stepIndex('add_ons');
  });

  // AI-key completion is the one gate the store doesn't already carry, so read
  // it from the canonical onboarding status (same signal the setup gate uses).
  const [hasApiKey, setHasApiKey] = useState(false);
  // Default optional so a funded trial is not locked before status returns.
  // Paid / expired workspaces re-lock only when the API says required: true.
  const [aiKeyRequired, setAiKeyRequired] = useState(false);
  const [aiKeyTitleFromApi, setAiKeyTitleFromApi] = useState<string | null>(null);
  const [aiKeyDescription, setAiKeyDescription] = useState(SETUP_AI_KEY_OPTIONAL_HINT);
  const aiKeyTitle =
    aiKeyTitleFromApi ??
    (aiKeyRequired ? SETUP_AI_KEY_REQUIRED_TITLE : SETUP_AI_KEY_OPTIONAL_TITLE);
  useEffect(() => {
    let active = true;
    fetch('/api/onboarding/status')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (active && d?.steps?.ai_provider) {
          const step = d.steps.ai_provider;
          setHasApiKey(!!step.completed);
          // RA-6801 / RA-7569: lock only when BYOK is actually required.
          // A missing `required` field must not re-lock a funded trial.
          setAiKeyRequired(step.required === true);
          // Keep specific status warnings, but use the wizard title for a normal trial.
          if (typeof step.title === 'string' && step.title.trim() && step.title !== TRIAL_AI_KEY_TITLE) {
            setAiKeyTitleFromApi(step.title);
          }
          if (typeof step.description === 'string' && step.description.trim()) {
            setAiKeyDescription(step.description);
          }
        }
      })
      .catch(() => {
        /* offline / not ready — stay optional so Skip is not the only way through */
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const { hydrationJobs, ...orgFields } = initial;
    setOrg(orgFields);
    for (const job of hydrationJobs) {
      setSectionStatus(jobKindToSectionKey(job.kind), jobStatusToHydrationState(job.status));
    }
    const hasBusinessHydration = hydrationJobs.some((job) => job.kind === 'ABR');
    if (!hasBusinessHydration && orgFields.country === 'NZ' && orgFields.legalName && orgFields.nzbn && orgFields.state && orgFields.timezone) {
      setSectionStatus('businessDetails', 'ready');
    }
  }, [initial, setOrg, setSectionStatus]);

  // SSE bridge — subscribe while a lookup is running: one that was already
  // running at page load, or one started on this page (hydrationRun bumps on
  // every accepted POST /api/setup/hydrate). Without the second case an ABR
  // lookup that failed never left "Looking up your business…" (J-04).
  const hydrationRun = useSetupStore((s) => s.hydrationRun);
  const runningAtLoad = initial.hydrationJobs.some((j) => j.status === 'RUNNING');
  useEffect(() => {
    if (!runningAtLoad && !hydrationRun) return;

    const es = new EventSource('/api/setup/hydrate/stream');
    es.onmessage = (e) => {
      try {
        const jobs: Array<{
          kind: 'ABR' | 'WEBSITE' | 'PRICING';
          status: string;
          errorMessage?: string | null;
        }> = JSON.parse(e.data);
        for (const job of jobs) {
          const section = jobKindToSectionKey(job.kind);
          setSectionStatus(section, jobStatusToHydrationState(job.status));
          if (job.kind === 'ABR') {
            setSectionError(
              section,
              job.status === 'ERROR' ? job.errorMessage ?? 'UPSTREAM_ERROR' : null,
            );
          }
        }
        // The server ends the stream once all three jobs are terminal; close
        // here too, or EventSource reconnects for the rest of the wizard.
        if (jobs.length === 3 && jobs.every((j) => j.status === 'READY' || j.status === 'ERROR' || j.status === 'MANUAL')) {
          es.close();
        }
        // Re-fetch the canonical Organization snapshot whenever a job hits READY
        if (jobs.some((j) => j.status === 'READY')) {
          fetch('/api/setup/state')
            .then(async (r) => {
              if (!r.ok) throw new Error(`state refetch ${r.status}`);
              return r.json();
            })
            .then((data) => {
              if (data?.data?.organization) {
                const { hydrationJobs: _drop, pricingConfig: _p, ...orgOnly } = data.data.organization;
                setOrg({
                  ...orgOnly,
                  setupStartedAt: orgOnly.setupStartedAt ? new Date(orgOnly.setupStartedAt).toISOString() : null,
                  setupCompletedAt: orgOnly.setupCompletedAt ? new Date(orgOnly.setupCompletedAt).toISOString() : null,
                });
              }
            })
            .catch((err) => {
              console.error('[setup] state refresh failed:', err);
              // Surface to the user rather than freezing mid-hydrate.
              setSectionStatus(jobKindToSectionKey('ABR'), 'error');
            });
        }
      } catch (err) {
        console.error('[setup] SSE parse error:', err);
      }
    };
    es.onerror = (err) => console.error('[setup] SSE error:', err);

    return () => es.close();
  }, [runningAtLoad, hydrationRun, setOrg, setSectionStatus, setSectionError]);

  // Locked one-step-at-a-time flow (Phase 4). Business details is the hard
  // gate; the AI key is optional for funded trials (D-022). Optional steps
  // never block. The flow ends on a "first report" step whose CTA is enabled
  // once required steps are done.
  const businessIdentifier = org?.country === 'NZ' ? org.nzbn : org?.abn;
  const businessComplete = !!(org?.legalName && businessIdentifier && org.state && org.timezone);
  const brandingComplete = !!(org?.logoUrl || org?.primaryColor);
  const pricingComplete = !!org?.pricingConfig;

  const steps: SetupStepperItem[] = [
    {
      key: 'welcome',
      title: 'Welcome',
      required: false,
      complete: false,
      description: 'What RestoreAssist does, how a job moves through it, and what setup asks of you.',
      // The overview leads. The video is a supplement, not the explanation:
      // it currently renders with no audio track and starts muted on mobile,
      // so a customer who never hears it still gets the whole picture here.
      content: (
        <div className="space-y-6">
          <WelcomeOverview />
          <details className="group rounded-xl border border-brand-navy/10 bg-[#F7F9FB] open:shadow-sm">
            <summary className="cursor-pointer list-none px-4 py-3 text-sm font-medium text-brand-navy marker:content-none [&::-webkit-details-marker]:hidden">
              <span className="underline decoration-brand-navy/25 underline-offset-4 group-open:no-underline">
                Watch a short overview video (optional)
              </span>
              <span className="mt-0.5 block text-xs font-normal text-brand-slate">
                Collapsed by default — read the summary above first.
              </span>
            </summary>
            <div className="border-t border-brand-navy/10 px-4 pb-4 pt-3">
              <VideoExplainer
                slug="remotion-onboarding-welcome"
                showCaptions={false}
                unavailableVariant="subtle"
                className="relative aspect-video w-full max-h-[min(40vh,420px)] overflow-hidden rounded-lg border border-brand-navy/10 bg-white shadow-sm"
              />
            </div>
          </details>
        </div>
      ),
    },
    {
      key: 'business',
      title: 'Business details',
      required: true,
      complete: businessComplete,
      description: 'Your legal name, business number, region and timezone keep reports and invoices locally correct.',
      content: <BusinessDetailsCard />,
    },
    {
      key: 'branding',
      title: 'Branding',
      required: false,
      complete: brandingComplete,
      description: 'Preview your letterhead live — logo, colours, and a short company line for every client document.',
      content: <BrandCard />,
    },
    {
      key: 'pricing',
      title: 'Pricing',
      required: false,
      complete: pricingComplete,
      description: 'Set your rate card once — estimates and invoices pick it up automatically.',
      content: <PricingCard />,
    },
    {
      // RA-8271: RestoreAssist is the CRM; the packs add field and admin
      // features on top. Every pack is shown here as a card so a new owner
      // sees what can be added before reaching the dashboard. Optional: it
      // never blocks, and a pack can be added any time from Field Add-Ons in
      // the side panel.
      key: 'add_ons',
      title: 'Field Add-Ons',
      required: false,
      complete: false,
      description: 'Optional packs that add field and admin features to your CRM. Add one now, or any time later from Field Add-Ons in the side panel.',
      // RA-8466: the short, skippable walkthrough leads; the deck stays the
      // one place to buy, and a checkout started here returns here.
      content: (
        <div className="space-y-6">
          {checkoutReturn ? (
            <p
              role="status"
              className="rounded-lg border border-brand-navy/10 bg-brand-navy/5 px-4 py-3 text-sm text-brand-navy dark:text-slate-100"
            >
              {checkoutReturn === 'cancelled' ? CHECKOUT_CANCELLED_NOTICE : CHECKOUT_DONE_NOTICE}
            </p>
          ) : null}
          <SimpleWalkthrough mode="setup" />
          <AddonCardDeck returnTo="setup" />
        </div>
      ),
    },
    {
      key: 'ai_key',
      title: aiKeyTitle,
      required: aiKeyRequired,
      complete: hasApiKey,
      description: aiKeyDescription,
      content: (
        <AiKeyCard
          onSaved={() => setHasApiKey(true)}
          hint={aiKeyDescription}
          title={
            aiKeyRequired
              ? SETUP_AI_KEY_REQUIRED_TITLE
              : SETUP_AI_KEY_OPTIONAL_TITLE
          }
          showKeyHelp={aiKeyRequired}
        />
      ),
    },
    {
      key: 'integrations',
      title: 'Integrations',
      required: false,
      complete: false,
      description: 'Send customer email from your own address, connect the tools you already use and confirm every feature is healthy.',
      content: (
        <div className="space-y-6">
          {/* Founder 17/12/2026: customer email from the business's own address. */}
          <BusinessEmailCard from="setup" />
          <IntegrationsCard />
          <FeatureHealthCard />
        </div>
      ),
    },
    {
      key: 'first_report',
      title: 'Your first report',
      required: false,
      complete: false,
      description: 'Everything is in place — turn a job into a report. Reference standard: AS-IICRC S500:2025.',
      content: (
        <div className="overflow-hidden rounded-2xl border border-brand-navy/10 bg-white shadow-sm">
          <div className="bg-linear-to-br from-brand-navy to-brand-deep px-6 py-8 text-center text-white sm:px-10">
            <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-brand-gold/20 ring-1 ring-brand-gold/40">
              <RAIcon name="success" size={24} decorative />
            </span>
            <h3 className="mt-4 text-xl font-semibold tracking-tight">You&apos;re ready to go</h3>
            <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-white/70">
              Finish setup, then we&apos;ll guide you through your first job — inspection, floor plan, and report — from the dashboard.
            </p>
          </div>
          <ul className="divide-y divide-brand-navy/5 px-6 py-2 sm:px-10">
            {[
              {
                label:
                  hasApiKey && aiKeyRequired
                    ? 'AI key connected'
                    : 'Report generation ready',
                done: hasApiKey,
              },
              { label: 'Business details saved', done: businessComplete },
              { label: 'Branding applied', done: brandingComplete },
              { label: 'Pricing configured', done: pricingComplete },
            ].map((row) => (
              <li key={row.label} className="flex items-center justify-between py-3 text-sm">
                <span className="text-brand-navy">{row.label}</span>
                <span
                  className={
                    row.done
                      ? 'rounded-full bg-success-subtle px-2.5 py-0.5 text-xs font-medium text-success-subtle-foreground'
                      : 'rounded-full bg-brand-cloud px-2.5 py-0.5 text-xs font-medium text-brand-slate'
                  }
                >
                  {row.done ? 'Done' : 'Later'}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ),
    },
  ];

  // Phase 4 — the terminal CTA is the finish path essentially every operator
  // takes, so it has to be the one that actually completes setup. Two things
  // must happen before we navigate, or turning `SETUP_WIZARD_ENABLED` on traps
  // the user in a redirect loop:
  //
  //  1. `POST /api/setup/activate` sets `Organization.setupCompletedAt`.
  //     Previously the ONLY caller was the Activate button inside
  //     FeatureHealthCard, which lives in the *optional* Integrations step —
  //     so an operator who took the wizard at its word and skipped the
  //     optional steps never activated at all, and the setup gate in
  //     `proxy.ts` bounced every dashboard path straight back to /setup.
  //
  //  2. The NextAuth JWT has to be re-minted. The gate reads
  //     `setupCompletedAt` off the token, and only a NextAuth route can
  //     rewrite that cookie — a server-component redirect cannot. Since
  //     `/setup` itself redirects to /dashboard once the DB row is set, a
  //     stale token turns the bounce into a /setup ↔ /dashboard ping-pong
  //     that ends in ERR_TOO_MANY_REDIRECTS. `update()` triggers the jwt()
  //     callback with `trigger: "update"`, which refreshes the claim.
  //
  // The navigation is a full document load, not a router.push, so the request
  // that follows is guaranteed to carry the refreshed cookie.
  const handleFinish = async () => {
    const res = await fetch('/api/setup/activate', { method: 'POST' });

    // 409 CONFLICT is "setup already activated" — the state we wanted, reached
    // by the operator having pressed Activate in the optional Integrations
    // step first. Treat it as success, not as a dead end.
    if (!res.ok && res.status !== 409) {
      const body = await res.json().catch(() => null);
      throw new Error(activationErrorMessage(res.status, body));
    }

    await refreshSession();
    window.location.assign('/dashboard/onboarding?welcome=1');
  };

  // RA-7427 — leave the wizard with one tap. Same three-step discipline as
  // finishing: activate (skip mode) → re-mint the JWT → full document load.
  const handleSkip = async () => {
    const res = await fetch('/api/setup/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ skip: true }),
    });
    if (!res.ok && res.status !== 409) {
      const body = await res.json().catch(() => null);
      throw new Error(activationErrorMessage(res.status, body));
    }
    await refreshSession();
    window.location.assign('/dashboard');
  };

  return (
    <SetupStepper items={steps} initialIndex={resumeIndex} onFinish={handleFinish} onSkip={handleSkip} />
  );
}
