import type { Metadata } from "next";
import { Button } from "@/components/ui/button";
import { loadBusinessContactByOrganizationId, telHref } from "@/lib/portal/business-contact";
import { readPulseUnsubscribeToken } from "@/lib/pulse/pulse-unsubscribe-token";

export const dynamic = "force-dynamic";

// Protected only by the secrecy of the URL. It must serve noindex, and
// robots.txt must not Disallow it, or a crawler could never read the noindex.
export const metadata: Metadata = {
  title: "Email preferences",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

// Its own light surface: a client arrives from an email, and the app's dark
// default background would otherwise hide this dark text.
const PAGE_CLASS =
  "min-h-screen bg-slate-50 px-6 py-16 text-center text-slate-800";

function readToken(token: string) {
  try {
    return readPulseUnsubscribeToken(token);
  } catch {
    return null;
  }
}

// This page never writes on load: mail scanners open links without anyone
// clicking, and that must not unsubscribe a client who asked for nothing.
export default async function PulseUnsubscribePage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string; done?: string }>;
}) {
  const { token, done } = await searchParams;

  if (done === "1") {
    return (
      <main className={PAGE_CLASS} role="status" aria-live="polite">
        <h1 className="mx-auto max-w-md text-xl font-semibold">You are unsubscribed</h1>
        <p className="mx-auto mt-3 max-w-md text-sm text-slate-600">
          You will no longer receive automatic progress updates or review requests by
          email from this business. The business can still contact you about
          your job, and your job page link will keep working.
        </p>
      </main>
    );
  }

  const details = token && readToken(token);
  if (!token || !details) {
    return (
      <main className={PAGE_CLASS} role="alert">
        <h1 className="mx-auto max-w-md text-xl font-semibold">Link not valid</h1>
        <p className="mx-auto mt-3 max-w-md text-sm text-slate-600">
          This unsubscribe link is invalid or incomplete. Contact your
          restoration provider if you still receive unwanted emails.
        </p>
      </main>
    );
  }

  const business = await loadBusinessContactByOrganizationId(details.organizationId);

  return (
    <main className={PAGE_CLASS} aria-labelledby="pulse-unsub-heading">
      <h1
        id="pulse-unsub-heading"
        className="mx-auto max-w-md text-xl font-semibold"
      >
        Stop automatic progress emails from {business?.name || "this business"}?
      </h1>
      <p className="mx-auto mt-3 max-w-md text-sm text-slate-600">
        Unsubscribing stops automatic progress updates and review requests by
        email. The business can still contact you about your job, and your job
        page link will keep working.
      </p>
      {business?.phone && (
        <a className="mt-3 inline-block underline" href={telHref(business.phone)}>
          Call {business.phone}
        </a>
      )}
      <form
        method="post"
        action={`/api/pulse/unsubscribe?token=${encodeURIComponent(token)}`}
        className="mt-6"
      >
        <input type="hidden" name="source" value="page" />
        <Button
          type="submit"
          className="bg-slate-800 text-white hover:bg-slate-700"
        >
          Unsubscribe
        </Button>
      </form>
    </main>
  );
}
