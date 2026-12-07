"use client";

import { useEffect, useRef, useState } from "react";
import { signIn } from "next-auth/react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { isValidAuMobile, normaliseAuMobile } from "./phone-validator";
import { validateHeadshotFile, squareCropToDataUrl } from "./headshot-utils";
import { apiErrorMessage } from "@/lib/api-error-message";
import {
  INVITE_PASSWORD_MIN_LENGTH,
  INVITE_PASSWORD_TOO_SHORT_MESSAGE,
  type InviteField,
} from "@/lib/invites/password-rules";

export interface IdentityValues {
  name: string;
  password: string;
  phone: string;
  headshotDataUrl: string;
}

/** A refusal from the server, to show beside the box it belongs to. */
export interface IdentityServerError {
  field: InviteField;
  message: string;
  /** Changes each time, so the same refusal twice is shown twice. */
  nonce: number;
}

interface Props {
  token: string;
  inviteeEmail: string;
  organizationName: string;
  onContinue: (values: IdentityValues) => void;
  /** What the user already typed, kept when they are sent back from step 2. */
  initialValues?: IdentityValues | null;
  serverError?: IdentityServerError | null;
}

type Errors = Partial<Record<InviteField, string>>;

const NETWORK_MESSAGE =
  "Could not reach the server. Check your connection and try again.";

// Every box, label and message takes its colour from the brand tokens through
// the card (`text-card-foreground`), never a fixed light or dark shade.
const INPUT_CLASS = "bg-background text-foreground";
const ERROR_CLASS = "text-sm text-destructive";
const HINT_CLASS = "text-xs text-muted-foreground";

export function InviteIdentityStep({
  token,
  inviteeEmail,
  organizationName,
  onContinue,
  initialValues = null,
  serverError = null,
}: Props) {
  const [name, setName] = useState(initialValues?.name ?? "");
  const [password, setPassword] = useState(initialValues?.password ?? "");
  const [phone, setPhone] = useState(initialValues?.phone ?? "");
  const [headshotDataUrl, setHeadshotDataUrl] = useState(
    initialValues?.headshotDataUrl ?? "",
  );
  const [errors, setErrors] = useState<Errors>(() =>
    serverError ? { [serverError.field]: serverError.message } : {},
  );
  const [showPassword, setShowPassword] = useState(false);
  const [checking, setChecking] = useState(false);

  const refs = useRef<Partial<Record<InviteField, HTMLInputElement | null>>>({});
  // The latest password the server accepted, so Continue does not ask twice.
  const acceptedPassword = useRef<string | null>(null);
  const currentPassword = useRef(password);
  currentPassword.current = password;

  function focusField(field: InviteField) {
    refs.current[field]?.focus();
  }

  function setFieldError(field: InviteField, message: string | null) {
    setErrors((prev) => {
      const next = { ...prev };
      if (message) next[field] = message;
      else delete next[field];
      return next;
    });
  }

  useEffect(() => {
    if (!serverError) return;
    setFieldError(serverError.field, serverError.message);
    focusField(serverError.field);
    // `nonce` is the trigger: the same message twice must show twice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverError?.nonce]);

  function handleGoogleStart() {
    // Carry the bearer token only in NextAuth's same-origin callback URL. The
    // callback verifies the authenticated Google email before returning to
    // Step 2; no script-readable cookie is created.
    void signIn("google", {
      callbackUrl: `/api/invites/oauth-complete?token=${encodeURIComponent(token)}`,
    });
  }

  async function handleHeadshot(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const result = validateHeadshotFile(file);
    if (!result.ok) {
      setFieldError("headshot", apiErrorMessage(result));
      return;
    }
    try {
      const dataUrl = await squareCropToDataUrl(file);
      setHeadshotDataUrl(dataUrl);
      setFieldError("headshot", null);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to process image";
      setFieldError("headshot", `Headshot upload failed: ${message}`);
    }
  }

  /** Ask the server whether this password may be used. Null means yes. */
  async function checkPasswordWithServer(candidate: string) {
    try {
      const res = await fetch(
        `/api/invites/${encodeURIComponent(token)}/check-password`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ password: candidate }),
        },
      );
      if (res.ok) return null;
      const data = await res.json().catch(() => ({}));
      return (
        apiErrorMessage(data) ??
        "Could not check this password. Try again in a moment."
      );
    } catch {
      return NETWORK_MESSAGE;
    }
  }

  /** Run the server check; show the answer beside the box. True when usable. */
  async function runPasswordCheck(candidate: string): Promise<boolean> {
    if (acceptedPassword.current === candidate) return true;
    setChecking(true);
    const problem = await checkPasswordWithServer(candidate);
    setChecking(false);
    // The user kept typing: this answer is about an older password.
    if (currentPassword.current !== candidate) return false;
    if (problem) {
      setFieldError("password", problem);
      return false;
    }
    acceptedPassword.current = candidate;
    setFieldError("password", null);
    return true;
  }

  function handlePasswordChange(value: string) {
    setPassword(value);
    acceptedPassword.current = null;
    setFieldError("password", null);
  }

  function handlePasswordBlur() {
    if (!password) return;
    if (password.length < INVITE_PASSWORD_MIN_LENGTH) {
      setFieldError("password", INVITE_PASSWORD_TOO_SHORT_MESSAGE);
      return;
    }
    void runPasswordCheck(password);
  }

  async function handleContinue() {
    const found: Errors = {};
    if (!name.trim()) found.name = "Please enter your full name";
    if (!isValidAuMobile(phone))
      found.phone = "Enter a 10-digit Australian mobile (04…)";
    if (password.length < INVITE_PASSWORD_MIN_LENGTH)
      found.password = INVITE_PASSWORD_TOO_SHORT_MESSAGE;
    if (!headshotDataUrl) found.headshot = "Please add a headshot";

    if (Object.keys(found).length > 0) {
      setErrors(found);
      const first = (["name", "phone", "password", "headshot"] as const).find(
        (f) => found[f],
      );
      if (first) focusField(first);
      return;
    }

    setErrors({});
    if (!(await runPasswordCheck(password))) {
      focusField("password");
      return;
    }
    onContinue({
      name: name.trim(),
      password,
      phone: normaliseAuMobile(phone),
      headshotDataUrl,
    });
  }

  const describedBy = (field: InviteField, hintId?: string) =>
    [hintId, errors[field] ? `${field}-error` : null]
      .filter(Boolean)
      .join(" ") || undefined;

  const fieldError = (field: InviteField) =>
    errors[field] ? (
      <p id={`${field}-error`} role="alert" className={ERROR_CLASS}>
        {errors[field]}
      </p>
    ) : null;

  return (
    <div className="space-y-4">
      <div>
        <p className="text-xs uppercase text-muted-foreground">RestoreAssist</p>
        <h2 className="text-lg font-semibold">You&apos;ve been invited</h2>
        <p className="text-sm text-muted-foreground">
          Joining <strong>{organizationName}</strong> as{" "}
          <strong>{inviteeEmail}</strong>
        </p>
      </div>

      <Button
        type="button"
        variant="secondary"
        className="w-full"
        onClick={handleGoogleStart}
      >
        Continue with Google
      </Button>

      <p className="text-center text-xs text-muted-foreground">— or —</p>

      <div className="space-y-2">
        <Label htmlFor="name">Your name</Label>
        <Input
          id="name"
          ref={(el) => {
            refs.current.name = el;
          }}
          className={INPUT_CLASS}
          autoComplete="name"
          value={name}
          aria-invalid={errors.name ? true : undefined}
          aria-describedby={describedBy("name")}
          onChange={(e) => {
            setName(e.target.value);
            setFieldError("name", null);
          }}
        />
        {fieldError("name")}
      </div>

      <div className="space-y-2">
        <Label htmlFor="phone">Mobile (used for SMS reminders)</Label>
        <Input
          id="phone"
          ref={(el) => {
            refs.current.phone = el;
          }}
          className={INPUT_CLASS}
          type="tel"
          inputMode="numeric"
          autoComplete="tel"
          value={phone}
          aria-invalid={errors.phone ? true : undefined}
          aria-describedby={describedBy("phone")}
          onChange={(e) => {
            setPhone(e.target.value);
            setFieldError("phone", null);
          }}
        />
        {fieldError("phone")}
      </div>

      <div className="space-y-2">
        <Label htmlFor="password">
          Set a password (min {INVITE_PASSWORD_MIN_LENGTH} chars)
        </Label>
        <div className="relative">
          <Input
            id="password"
            ref={(el) => {
              refs.current.password = el;
            }}
            className={`${INPUT_CLASS} pr-16`}
            type={showPassword ? "text" : "password"}
            autoComplete="new-password"
            value={password}
            aria-invalid={errors.password ? true : undefined}
            aria-describedby={describedBy("password", "password-hint")}
            onChange={(e) => handlePasswordChange(e.target.value)}
            onBlur={handlePasswordBlur}
          />
          <button
            type="button"
            className="absolute inset-y-0 right-0 flex w-14 items-center justify-center rounded-md text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
            aria-label={showPassword ? "Hide password" : "Show password"}
            aria-pressed={showPassword}
            onClick={() => setShowPassword((v) => !v)}
          >
            {showPassword ? "Hide" : "Show"}
          </button>
        </div>
        <p id="password-hint" className={HINT_CLASS}>
          Use at least {INVITE_PASSWORD_MIN_LENGTH} characters. A password
          that has appeared in a data breach is not accepted.
        </p>
        {/* Out of the layout on purpose: pressing Continue blurs the box, and a
            visible line appearing then would move the button mid-click. The
            button itself reads "Checking…" for sighted users. */}
        <p className="sr-only" role="status">
          {checking ? "Checking your password…" : ""}
        </p>
        {fieldError("password")}
      </div>

      <div className="space-y-2">
        <Label htmlFor="headshot">Headshot (required)</Label>
        <Input
          id="headshot"
          ref={(el) => {
            refs.current.headshot = el;
          }}
          className={INPUT_CLASS}
          type="file"
          accept="image/jpeg,image/png"
          capture="user"
          required
          aria-required="true"
          aria-invalid={errors.headshot ? true : undefined}
          aria-describedby={describedBy("headshot", "headshot-hint")}
          onChange={handleHeadshot}
        />
        <p id="headshot-hint" className={HINT_CLASS}>
          A clear photo of your face (JPEG or PNG). It appears on your
          evidence photos, and you cannot join without it.
        </p>
        {headshotDataUrl && (
          <img
            src={headshotDataUrl}
            alt="Headshot preview"
            className="h-20 w-20 rounded-full object-cover"
          />
        )}
        {fieldError("headshot")}
      </div>

      <Button
        type="button"
        className="w-full"
        // Not disabled while checking: the password box losing focus starts a
        // check, and disabling here would swallow the click that caused it.
        onClick={() => void handleContinue()}
      >
        {checking ? "Checking…" : "Continue →"}
      </Button>
    </div>
  );
}
