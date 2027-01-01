"use client";

/**
 * RA-1249 / RA-2998 — Dedicated invite acceptance page.
 *
 * /invite/[token]
 *   - Fetches invite preview via GET /api/invites/[token]
 *   - Step 1 (identity): credentials path collects name/password/phone/headshot,
 *     or Google path sets an invite_token cookie and dispatches signIn("google").
 *   - Step 2 (terms): user accepts ToS + chain-of-custody, POSTs to
 *     /api/invites/[token]. On success, credentials path signs the user in via
 *     NextAuth. A technician (role USER) lands on Field Mode (/dashboard/field);
 *     a manager or admin lands on /dashboard?firstRun=tech.
 *   - ?error=<code> is set by /api/invites/oauth-complete when the Google
 *     sign-in cannot complete the invite; INVITE_ERROR_MESSAGES explains it.
 */

import { useEffect, useState } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { signIn, useSession } from "next-auth/react";
import Link from "next/link";
import { AlertCircle, Loader2 } from "lucide-react";
import toast from "react-hot-toast";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  InviteIdentityStep,
  type IdentityServerError,
  type IdentityValues,
} from "@/components/invite/InviteIdentityStep";
import { InviteTermsStep } from "@/components/invite/InviteTermsStep";
import {
  isValidAuMobile,
  normaliseAuMobile,
} from "@/components/invite/phone-validator";
import {
  validateHeadshotFile,
  squareCropToDataUrl,
} from "@/components/invite/headshot-utils";
import { apiErrorMessage } from "@/lib/api-error-message";
import {
  linkReplyKind,
  TEMPORARY_LINK_MESSAGE,
} from "@/lib/public-link-reply";
import { INVITE_FIELDS, type InviteField } from "@/lib/invites/password-rules";

/**
 * Codes /api/invites/oauth-complete redirects back with. `mismatch` and
 * `signin` leave the invite usable, so the page explains them above step 1;
 * the rest replace the raw preview error.
 */
const INVITE_ERROR_MESSAGES: Record<string, string> = {
  mismatch:
    "The Google account you signed in with does not match the email address this invitation was sent to. Sign in with that address, or create a password below.",
  signin:
    "Google sign-in did not finish. Try again, or create a password below.",
  expired:
    "This invitation has expired. Ask the person who invited you to send a new one.",
  used: "This invitation has already been accepted. Sign in to continue.",
  not_found:
    "This invitation could not be found. Check the link, or ask for a new invitation.",
  invalid:
    "This invitation link is not valid. Check the link, or ask for a new invitation.",
};

const NETWORK_ERROR_MESSAGE =
  "Could not reach the server. Check your connection and try again.";

/**
 * The first form box the server named in `error.fields`, with its message.
 * The server names the box (RA-8962), so the page never guesses from wording.
 */
function refusedField(
  data: unknown,
): { field: InviteField; message: string } | null {
  const fields = (data as { error?: { fields?: unknown } } | null)?.error
    ?.fields;
  if (!fields || typeof fields !== "object") return null;
  for (const field of INVITE_FIELDS) {
    const message = (fields as Record<string, unknown>)[field];
    if (typeof message === "string" && message.trim()) {
      return { field, message };
    }
  }
  return null;
}

interface InvitePreview {
  email: string;
  role: string;
  roleLabel: string;
  organizationName: string;
  inviterName: string;
  expiresAt: string;
}

export default function InviteAcceptPage() {
  const params = useParams<{ token: string }>();
  const searchParams = useSearchParams() ?? new URLSearchParams();
  const router = useRouter();
  const { update: updateSession } = useSession();
  const token = params?.token as string | undefined;

  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(true);
  const [previewError, setPreviewError] = useState<string | null>(null);
  // UNI-4170: a 429 or 5xx on the preview is temporary; offer a retry.
  const [previewTemporary, setPreviewTemporary] = useState(false);

  const errorCode = searchParams?.get("error") ?? null;
  // Own keys only: `?error=__proto__` must not read the object prototype.
  const inviteErrorMessage =
    errorCode &&
    Object.prototype.hasOwnProperty.call(INVITE_ERROR_MESSAGES, errorCode)
      ? INVITE_ERROR_MESSAGES[errorCode]
      : null;

  const initialStep = searchParams?.get("step") === "2" ? "terms" : "identity";
  const [step, setStep] = useState<"identity" | "terms">(initialStep);
  const [identity, setIdentity] = useState<IdentityValues | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // RA-8962: why the last attempt failed. Shown on the page, never only in a
  // toast, and `identityError` sends the user back to the box that needs it.
  const [acceptError, setAcceptError] = useState<string | null>(null);
  const [identityError, setIdentityError] =
    useState<IdentityServerError | null>(null);

  // Google-OAuth path: when the user lands on Step 2 directly (no identity
  // collected on Step 1) they still need to supply phone + headshot before
  // the POST will validate. See F3 of PR #989.
  const [googlePhone, setGooglePhone] = useState("");
  const [googleHeadshotDataUrl, setGoogleHeadshotDataUrl] = useState("");
  const [googleExtrasError, setGoogleExtrasError] = useState<string | null>(
    null,
  );

  async function handleGoogleHeadshot(
    e: React.ChangeEvent<HTMLInputElement>,
  ) {
    const file = e.target.files?.[0];
    if (!file) return;
    const result = validateHeadshotFile(file);
    if (!result.ok) {
      setGoogleExtrasError(apiErrorMessage(result));
      return;
    }
    const dataUrl = await squareCropToDataUrl(file);
    setGoogleHeadshotDataUrl(dataUrl);
    setGoogleExtrasError(null);
  }

  const isGooglePath = step === "terms" && !identity;
  const googleExtrasValid =
    isValidAuMobile(googlePhone) && Boolean(googleHeadshotDataUrl);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;

    (async () => {
      try {
        const res = await fetch(`/api/invites/${encodeURIComponent(token)}`);
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (!res.ok) {
          if (linkReplyKind(res.status) === "temporary") {
            setPreviewTemporary(true);
          } else {
            setPreviewError(apiErrorMessage(data) ?? "Failed to load invite");
          }
        } else {
          setPreview(data as InvitePreview);
        }
      } catch {
        // A fetch that throws (network down) is temporary too.
        if (!cancelled) setPreviewTemporary(true);
      } finally {
        if (!cancelled) setLoadingPreview(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [token]);

  if (loadingPreview) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-muted p-4">
        <div className="flex items-center gap-3 text-foreground">
          <Loader2 className="h-5 w-5 animate-spin" />
          Loading invite…
        </div>
      </div>
    );
  }

  if (previewTemporary) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-muted p-4">
        <div className="w-full max-w-md space-y-4 text-center">
          <Alert>
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>{TEMPORARY_LINK_MESSAGE}</AlertDescription>
          </Alert>
          <button
            type="button"
            className="min-h-11 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground"
            onClick={() => window.location.reload()}
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  if (previewError || !preview || !token) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-muted p-4">
        <div className="w-full max-w-md space-y-4">
          <Alert variant="destructive">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>
              {inviteErrorMessage ??
                previewError ??
                "This invite is no longer available."}
            </AlertDescription>
          </Alert>
          <div className="text-center text-sm text-muted-foreground">
            Already have an account?{" "}
            <Link href="/login" className="text-primary underline">
              Login
            </Link>
          </div>
        </div>
      </div>
    );
  }

  function handleIdentityContinue(values: IdentityValues) {
    setIdentity(values);
    setIdentityError(null);
    setAcceptError(null);
    setStep("terms");
  }

  async function handleSubmit(values: {
    acceptedTerms: boolean;
    acceptedChainOfCustody: boolean;
  }) {
    if (!preview || !token) return;

    // Google path must supply phone + headshot before we POST, otherwise the
    // server returns 400 on the empty fields.
    if (!identity) {
      if (!isValidAuMobile(googlePhone)) {
        setGoogleExtrasError("Enter a 10-digit Australian mobile (04…)");
        return;
      }
      if (!googleHeadshotDataUrl) {
        setGoogleExtrasError("Please add a headshot");
        return;
      }
    }

    setSubmitting(true);
    setAcceptError(null);
    try {
      const body = identity
        ? {
            name: identity.name,
            password: identity.password,
            phone: identity.phone,
            headshotDataUrl: identity.headshotDataUrl,
            acceptedTerms: values.acceptedTerms,
            acceptedChainOfCustody: values.acceptedChainOfCustody,
          }
        : {
            provider: "google" as const,
            name: preview.email.split("@")[0],
            phone: normaliseAuMobile(googlePhone),
            headshotDataUrl: googleHeadshotDataUrl,
            acceptedTerms: values.acceptedTerms,
            acceptedChainOfCustody: values.acceptedChainOfCustody,
          };

      const res = await fetch(`/api/invites/${encodeURIComponent(token)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const message = apiErrorMessage(data) ?? "Failed to accept invite";
        const refused = refusedField(data);
        if (identity && refused) {
          // Back to step 1, beside the box that needs changing.
          setIdentityError({
            field: refused.field,
            message: refused.message,
            nonce: Date.now(),
          });
          setStep("identity");
        } else if (!identity && refused?.field === "phone") {
          setGoogleExtrasError(refused.message);
        } else if (!identity && refused?.field === "headshot") {
          setGoogleExtrasError(refused.message);
        } else {
          setAcceptError(message);
        }
        return;
      }

      if (data.headshotSaved === false) {
        toast.error(
          typeof data.warning === "string" && data.warning.trim()
            ? data.warning
            : "Your photo did not save. You can add it later from your profile.",
          { duration: 8000 },
        );
      }

      if (identity) {
        const signInResult = await signIn("credentials", {
          email: preview.email,
          password: identity.password,
          redirect: false,
        });
        if (signInResult?.error) {
          toast.error("Account created — sign-in failed. Please sign in.");
          router.push("/login");
          return;
        }
      }
      // Invite acceptance changes role, organisation, onboarding and billing
      // claims in the database. Refresh the JWT before navigating so the
      // dashboard and middleware do not act on the pre-invite session.
      try {
        await updateSession();
      } catch {
        // The server has already committed the invitation at this point. Do
        // not misreport that durable success as a generic network failure or
        // leave the invitee retrying a now-consumed bearer token.
        toast.error(
          "Invitation accepted, but your session could not be refreshed. Please sign in again.",
        );
        router.push(
          `/login?email=${encodeURIComponent(preview.email)}&inviteAccepted=1`,
        );
        return;
      }
      // A technician's work is on site: send them to Field Mode. Managers and
      // admins keep the dashboard first-run.
      router.push(
        preview.role === "USER" ? "/dashboard/field" : "/dashboard?firstRun=tech",
      );
    } catch {
      setAcceptError(NETWORK_ERROR_MESSAGE);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-muted p-4">
      <div className="w-full max-w-md">
        <div data-testid="invite-card" className="rounded-2xl border border-border bg-card p-6 text-card-foreground shadow-xl sm:p-8">
          {inviteErrorMessage && (
            <Alert variant="destructive" className="mb-4">
              <AlertCircle className="h-4 w-4" />
              <AlertDescription>{inviteErrorMessage}</AlertDescription>
            </Alert>
          )}
          {step === "identity" ? (
            <InviteIdentityStep
              token={token}
              inviteeEmail={preview.email}
              organizationName={preview.organizationName}
              onContinue={handleIdentityContinue}
              initialValues={identity}
              serverError={identityError}
            />
          ) : (
            <>
              {isGooglePath && (
                <div
                  className="space-y-4 pb-4 mb-4 border-b border-border"
                  data-testid="google-extras"
                >
                  <div>
                    <p className="text-sm text-muted-foreground">
                      A couple more details before you finish joining:
                    </p>
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="google-phone">
                      Mobile (used for SMS reminders)
                    </Label>
                    <Input
                      id="google-phone"
                      type="tel"
                      inputMode="numeric"
                      autoComplete="tel"
                      value={googlePhone}
                      onChange={(e) => setGooglePhone(e.target.value)}
                    />
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="google-headshot">
                      Headshot (required) · used on your evidence photos
                    </Label>
                    <Input
                      id="google-headshot"
                      type="file"
                      accept="image/jpeg,image/png"
                      capture="user"
                      onChange={handleGoogleHeadshot}
                    />
                    {googleHeadshotDataUrl && (
                      <img
                        src={googleHeadshotDataUrl}
                        alt="Headshot preview"
                        className="h-20 w-20 rounded-full object-cover"
                      />
                    )}
                  </div>

                  {googleExtrasError && (
                    <p role="alert" className="text-sm text-destructive">
                      {googleExtrasError}
                    </p>
                  )}
                </div>
              )}
              <InviteTermsStep
                organizationName={preview.organizationName}
                inviterName={preview.inviterName}
                roleLabel={preview.roleLabel}
                submitting={submitting}
                disabled={isGooglePath && !googleExtrasValid}
                error={acceptError}
                onSubmit={handleSubmit}
              />
            </>
          )}

          <div className="mt-6 text-center text-xs text-muted-foreground">
            Already have an account?{" "}
            <Link href="/login" className="text-primary underline">
              Sign in
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
