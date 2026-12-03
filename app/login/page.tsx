"use client";

import { useState, useEffect, useRef } from "react";
import { signIn, getSession, useSession } from "next-auth/react";
import { endOfflineSession } from "@/lib/offline/account-boundary";
import { signInWithOAuth } from "@/lib/oauth-native";
import { UnsentClaimsNotice } from "@/components/offline/UnsentClaimsNotice";
import { isCapacitorIOS } from "@/lib/capacitor";
import { useServerIosShell } from "@/components/capacitor/ShellPlatformProvider";
import { useSearchParams } from "next/navigation";
import { safeCallbackUrl } from "@/lib/auth/safe-callback-url";
import Link from "next/link";
import { motion } from "framer-motion";
import { Eye, EyeOff, Mail, Lock, ArrowRight } from "lucide-react";
import { notifyError, notifySuccess } from "@/lib/notify";
import { MarketingShell } from "@/components/landing/home";
import { CONTAINER, FONT_DISPLAY } from "@/components/landing/home/motion";
import { CLIENT_PORTAL_PUBLIC_CTA } from "@/lib/portal/canonical-entry";

function LoginForm() {
  const { data: currentSession } = useSession();
  const submitting = useRef(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState("");
  // RA-2073 — Sign in with Apple is now fully wired (see useEffect below).
  // The previous workaround that hid both third-party buttons on iOS for
  // the 1.0(4)..1.0(10) builds is no longer needed.
  // Track whether we're inside the iOS Capacitor shell. Used to:
  //   1. Default rememberMe to true (field techs want a 90-day session).
  //   2. Show the Apple Sign-In button via the native plugin path even
  //      when NEXT_PUBLIC_APPLE_SIGNIN_ENABLED is unset — the env flag
  //      gates the web AppleProvider (which needs APPLE_CLIENT_ID +
  //      APPLE_CLIENT_SECRET) but the native plugin only needs the
  //      bundle ID and verifies the JWT via Apple's JWKS directly.
  const [isIOS, setIsIOS] = useState(false);
  const [shellChecked, setShellChecked] = useState(false);
  // Apple 3.1.1: the iOS shell must not steer users to a web sign-up. The
  // server verdict (request user-agent, see BillingGate) covers current
  // shells. Older shells send no token, so the link is also held back until
  // the client check has run: it is never in the server HTML.
  const hideSignUp = useServerIosShell() === true || !shellChecked || isIOS;
  // RA-2076 (1.0.4) — Continue with Google is now native on iOS (via the
  // capgo plugin), so the 1.0.3 hide-on-iOS gate is removed. Apple
  // guideline 4.8 still satisfied because Apple Sign-In is shown as a
  // peer button.
  // RA-1587 — 2FA state. `totp` is the 6-digit code; `needsTotp` is
  // toggled true after the server bounces the first submission with
  // `2FA_REQUIRED`. We keep `email` + `password` in state so the
  // follow-up submission carries them without re-prompting.
  const [totp, setTotp] = useState("");
  const [needsTotp, setNeedsTotp] = useState(false);
  // RA-2074 — "Stay signed in" toggle. Defaults true on iOS shell
  // (field technicians want long-lived sessions on company devices),
  // false on web (shared browsers + better default for least-privilege).
  // The actual default is set in the iOS-detect effect below so SSR
  // hydration matches.
  const [rememberMe, setRememberMe] = useState(false);
  const searchParams = useSearchParams();
  const switchingAccount = searchParams?.get("switchAccount") === "google" || Boolean(currentSession?.user);
  // An explicit account switch starts at the dashboard, never at another
  // account's job-specific callback. Normal sign-in preserves safe deep links.
  const callbackUrl = switchingAccount ? "/dashboard" : safeCallbackUrl(searchParams?.get("callbackUrl"));

  useEffect(() => {
    if (searchParams?.get("error")) {
      setError("Sign-in was cancelled or could not be completed. Choose your account and try again, or use your original sign-in method.");
    }
  }, [searchParams]);

  useEffect(() => {
    const reset = () => { submitting.current = false; setIsLoading(false); };
    window.addEventListener("pageshow", reset);
    return () => window.removeEventListener("pageshow", reset);
  }, []);

  // Pre-fill email if coming from signup
  useEffect(() => {
    const emailParam = searchParams?.get("email");
    if (emailParam) {
      setEmail(emailParam);
    }
  }, [searchParams]);

  // RA-2073 — Sign in with Apple is now fully wired (Phase 2 complete:
  // Services ID `com.restoreassist.signin`, .p8 key, JWT secret in Vercel,
  // Universal Links AASA file with team prefix `L3TJL6HUJ7.com.restoreassist.app`).
  // Both Continue with Google and Continue with Apple are now safe to show
  // on the iOS Capacitor shell. Apple guideline 4.8 is satisfied because
  // SiwA is a peer button to Google. The associated-domains entitlement
  // (`applinks:restoreassist.app`) ships in the same TestFlight build so
  // SFSafariViewController hands the OAuth callback back to the WebView
  // with cookies attached.
  useEffect(() => {
    const onIos = isCapacitorIOS();
    setIsIOS(onIos);
    setShellChecked(true);
    // RA-2074 — default rememberMe TRUE on iOS shell so field techs
    // get a 90-day session by default. Web users opt in via checkbox.
    setRememberMe(onIos);
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting.current) return;
    submitting.current = true;
    setIsLoading(true);
    setError("");

    try {
      endOfflineSession();
      const result = await signIn("credentials", {
        email,
        password,
        totp: totp || undefined,
        // RA-2074 — forward "Stay signed in" to the server. CredentialsProvider
        // reads this and stamps a 90-day customExp instead of 7-day.
        rememberMe: rememberMe ? "true" : "false",
        redirect: false,
      });

      if (result?.error === "2FA_REQUIRED") {
        // Account has 2FA enabled. Reveal the TOTP field and ask for a code.
        setNeedsTotp(true);
        setError("Enter your 6-digit authenticator code to continue.");
        notifyError("Authenticator code required");
      } else if (result?.error === "2FA_INVALID") {
        setNeedsTotp(true);
        const message = "Invalid authenticator code. Try again.";
        setError(message);
        notifyError(message);
      } else if (result?.error?.startsWith("ACCOUNT_LOCKED:")) {
        // RA-1590 — too many failures in the rolling window. Show the
        // retry window so the user knows when to come back.
        const secs = Number(result.error.split(":")[1]) || 900;
        const mins = Math.max(1, Math.ceil(secs / 60));
        const msg = `Too many failed attempts. Try again in ${mins} minute${mins === 1 ? "" : "s"}, or reset your password.`;
        setError(msg);
        notifyError(msg);
      } else if (result?.error) {
        const message = "Invalid email or password";
        setError(message);
        notifyError(message);
      } else if (result?.ok) {
        // Check if user needs to change password
        const session = await getSession();
        if (!session?.user?.id || session.user.email?.toLowerCase() !== email.trim().toLowerCase()) {
          throw new Error("Could not confirm the selected account");
        }
        if (session?.user?.mustChangePassword) {
          notifySuccess("Login successful! Please change your password.");
          window.location.href = "/dashboard/change-password";
        } else {
          // P1 #16 — honour `?callbackUrl=` from middleware-driven login
          // redirects, validated against the same-origin allowlist so an
          // attacker cannot weaponise the login flow into an open redirect.
          const target = callbackUrl;
          notifySuccess("Login successful! Welcome back!");
          window.location.href = target;
        }
      } else {
        throw new Error("Sign-in did not complete");
      }
    } catch {
      const message = "An error occurred. Please try again.";
      setError(message);
      notifyError(message);
    } finally {
      submitting.current = false;
      setIsLoading(false);
    }
  };

  const handleOAuthSignIn = async (provider: "google" | "apple") => {
    if (submitting.current) return;
    submitting.current = true;
    setIsLoading(true);
    setError("");
    try {
      await signInWithOAuth(provider, { callbackUrl });
    } catch {
      const message = "Sign-in was cancelled or could not be completed. Please try again.";
      setError(message);
      notifyError(message);
    } finally {
      submitting.current = false;
      setIsLoading(false);
    }
  };

  const googleLabel = switchingAccount || currentSession?.user
    ? "Use another Google account"
    : "Continue with Google";

  return (
    <div className={`${CONTAINER} flex justify-center py-14 sm:py-20`}>
      <motion.div
        initial={{ opacity: 1, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.6 }}
        className="w-full max-w-md"
      >
        {/* Logo */}
        <div className="mb-8 text-center">
          <motion.h1
            className={`${FONT_DISPLAY} mb-2 text-3xl font-semibold tracking-[-0.03em] text-brand-navy sm:text-4xl`}
          >
            RestoreAssist
          </motion.h1>
          <p className="text-slate-600">Sign in to your account</p>
        </div>

        {/* Login Form */}
        <motion.div
          initial={{ opacity: 1, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.6, delay: 0.2 }}
          className="bg-white border border-slate-200/90 rounded-2xl p-8 shadow-[0_1px_3px_rgba(15,23,42,0.04)]"
        >
          <UnsentClaimsNotice />
          {currentSession?.user && (
            <div className="mb-6 rounded-lg border border-slate-200 p-3 text-sm text-slate-700">
              <p>Currently signed in as <strong className="break-all">{currentSession.user.email}</strong>.</p>
              <p>Choose the account for the business you want to work in.</p>
              <a href="/dashboard" className="underline">Continue with this account</a>
            </div>
          )}
          <form method="post"
            onSubmit={handleSubmit}
            className="space-y-6"
            // 1.0.4 (RA-2076): on (was off) so iOS native AutoFill / iCloud
            // Keychain offers to save the username + password after a
            // successful sign-in, and pre-fills both fields on subsequent
            // visits. AASA already declares the `webcredentials` block for
            // restoreassist.app, so the iOS app shell shares its credential
            // entries with Safari / other devices on the same iCloud account.
            autoComplete="on"
          >
            {/* Email Field */}
            <div>
              <label
                htmlFor="email"
                className="block text-sm font-medium text-brand-navy mb-2"
              >
                Email Address
              </label>
              <div className="relative">
                <Mail
                  size={20}
                  className="absolute left-3 top-1/2 transform -translate-y-1/2 text-slate-600"
                />
                <input
                  id="email"
                  type="email"
                  name="email"
                  // 1.0.4 (RA-2076): "username" pairs with "current-password"
                  // on the password field to mark this as a sign-in form. iOS
                  // AutoFill recognises that pair and offers Save / Use Saved
                  // Password. "off" suppressed those prompts entirely.
                  autoComplete="username"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="w-full pl-10 pr-4 py-3 bg-white border border-slate-200 rounded-xl text-brand-navy placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-brand-harbour/25 focus:border-brand-harbour transition-all duration-300"
                  placeholder="Enter your email"
                  required
                />
              </div>
            </div>

            {/* Password Field */}
            <div>
              <label
                htmlFor="password"
                className="block text-sm font-medium text-brand-navy mb-2"
              >
                Password
              </label>
              <div className="relative">
                <Lock
                  size={20}
                  className="absolute left-3 top-1/2 transform -translate-y-1/2 text-slate-600"
                />
                <input
                  id="password"
                  type={showPassword ? "text" : "password"}
                  name="password"
                  // 1.0.4 (RA-2076): "current-password" — this is a sign-in
                  // form, not a registration form (the latter would use
                  // "new-password"). iOS AutoFill needs this to offer Save
                  // Password / Use Saved Password.
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full pl-10 pr-12 py-3 bg-white border border-slate-200 rounded-xl text-brand-navy placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-brand-harbour/25 focus:border-brand-harbour transition-all duration-300"
                  placeholder="Enter your password"
                  required
                />
                <button
                  type="button"
                  aria-label={showPassword ? "Hide password" : "Show password"}
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-1 top-1/2 flex min-h-[44px] min-w-[44px] -translate-y-1/2 items-center justify-center p-3 text-slate-500 transition-colors hover:text-brand-navy"
                >
                  {showPassword ? <EyeOff size={20} /> : <Eye size={20} />}
                </button>
              </div>
            </div>

            {/* RA-1587 / RA-1588 — 2FA code OR recovery code. Only
                rendered after the server signals the account has 2FA
                enabled (prevents enumeration). Accepts either:
                  - 6-digit TOTP from the authenticator app, OR
                  - XXXXX-XXXXX single-use recovery code. */}
            {needsTotp && (
              <div>
                <label
                  htmlFor="totp"
                  className="block text-sm font-medium text-brand-navy mb-2"
                >
                  6-digit code or recovery code
                </label>
                <input
                  id="totp"
                  type="text"
                  inputMode="text"
                  autoComplete="one-time-code"
                  maxLength={16}
                  value={totp}
                  onChange={(e) => setTotp(e.target.value.slice(0, 16))}
                  placeholder="123456 or ABCDE-FGHIJ"
                  required
                  className="w-full px-4 py-3 bg-white border border-slate-200 rounded-lg text-brand-navy placeholder:text-slate-400 focus:outline-none focus:border-brand-harbour focus:ring-2 focus:ring-brand-harbour/25 tracking-widest text-center text-lg"
                  autoFocus
                />
                <p className="text-xs text-slate-600 mt-2">
                  Lost your device? Enter one of the recovery codes you saved
                  when you enabled 2FA. Each is single-use.
                </p>
              </div>
            )}

            {/* RA-2074 — "Stay signed in" toggle. Defaults true inside
                the iOS Capacitor shell so field technicians get a
                90-day session and don't re-auth between shifts.
                Defaults false on web — shared-browser hygiene. */}
            <div className="flex items-center justify-between">
              <label
                htmlFor="rememberMe"
                className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer select-none"
              >
                <input
                  id="rememberMe"
                  name="rememberMe"
                  type="checkbox"
                  checked={rememberMe}
                  onChange={(e) => setRememberMe(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 bg-white text-brand-harbour focus:ring-2 focus:ring-brand-harbour/30"
                />
                Stay signed in
              </label>
            </div>

            {/* Error Message */}
            {error && (
              <motion.div
                role="alert"
                aria-live="assertive"
                initial={{ opacity: 0, y: -10 }}
                animate={{ opacity: 1, y: 0 }}
                className="p-3 bg-red-50 border border-red-200 rounded-lg text-red-700 text-sm"
              >
                {error}
              </motion.div>
            )}

            {/* Submit Button */}
            <motion.button
              type="submit"
              disabled={isLoading}
              className="w-full py-3.5 bg-brand-navy rounded-xl font-semibold text-white hover:bg-brand-navy-hover transition-colors duration-200 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
              whileHover={{ scale: 1.02 }}
              whileTap={{ scale: 0.98 }}
              style={{ fontFamily: "var(--font-landing-display), Outfit, sans-serif" }}
            >
              {isLoading ? (
                <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
              ) : (
                <>
                  Sign In
                  <ArrowRight size={20} />
                </>
              )}
            </motion.button>
          </form>

          {/* Third-party auth (Google + Apple). Always rendered now that
              SiwA is wired end-to-end (RA-2073). The previous iOS gate
              has been removed; both buttons show on web AND in the iOS
              Capacitor shell. */}
          {/* Divider */}
          <div className="my-6 flex items-center">
            <div className="flex-1 border-t border-slate-200" />
            <span className="px-4 text-slate-600 text-sm">or</span>
            <div className="flex-1 border-t border-slate-200" />
          </div>

          {/* Google Sign In — 1.0.4 (RA-2076) re-enables this on iOS via
              the @capgo/capacitor-social-login native plugin (same one
              that backs Apple). Web behaviour unchanged. */}
          <motion.button
            onClick={() => handleOAuthSignIn("google")}
            disabled={isLoading}
            className="w-full py-3 bg-white border border-slate-200 rounded-xl font-medium text-brand-navy hover:bg-slate-50 transition-colors duration-200 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-3"
            whileHover={{ scale: 1.02 }}
            whileTap={{ scale: 0.98 }}
            style={{ fontFamily: "var(--font-landing-display), Outfit, sans-serif" }}
          >
            {isLoading ? (
              <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
            ) : (
              <>
                <svg className="w-5 h-5" viewBox="0 0 24 24">
                  <path
                    fill="currentColor"
                    d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                  />
                  <path
                    fill="currentColor"
                    d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                  />
                  <path
                    fill="currentColor"
                    d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
                  />
                  <path
                    fill="currentColor"
                    d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
                  />
                </svg>
                {googleLabel}
              </>
            )}
          </motion.button>

          {/* Sign in with Apple. Apple guideline 4.8 requires this option
              whenever a third-party login is offered. Shown when:
                - iOS Capacitor shell: native plugin verifies the JWT via
                  Apple's JWKS — no Service ID + .p8 secret needed
                  server-side. The flow stays inside WKWebView so cookies
                  land where the dashboard middleware reads them.
                - Web: requires NEXT_PUBLIC_APPLE_SIGNIN_ENABLED=true AND
                  APPLE_CLIENT_ID + APPLE_CLIENT_SECRET configured for the
                  NextAuth AppleProvider. */}
          {(isIOS ||
            process.env.NEXT_PUBLIC_APPLE_SIGNIN_ENABLED === "true") && (
            <motion.button
              onClick={() => handleOAuthSignIn("apple")}
              disabled={isLoading}
              className="mt-3 flex w-full items-center justify-center gap-3 rounded-xl border border-brand-navy bg-brand-navy py-3 font-medium text-white transition-colors duration-200 hover:bg-brand-navy-hover disabled:cursor-not-allowed disabled:opacity-50"
              whileHover={{ scale: 1.02 }}
              whileTap={{ scale: 0.98 }}
              style={{ fontFamily: "var(--font-landing-display), Outfit, sans-serif" }}
              aria-label="Continue with Apple"
            >
              {isLoading ? (
                <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
              ) : (
                <>
                  <svg
                    className="w-5 h-5"
                    viewBox="0 0 24 24"
                    fill="currentColor"
                    aria-hidden="true"
                  >
                    <path d="M17.05 20.28c-.98.95-2.05.86-3.08.43-1.09-.46-2.08-.48-3.24 0-1.44.62-2.2.44-3.06-.42C2.79 15.25 3.51 7.59 9.05 7.31c1.35.07 2.29.74 3.08.8 1.18-.24 2.31-.93 3.57-.84 1.51.12 2.65.72 3.4 1.8-3.12 1.87-2.38 5.98.48 7.13-.57 1.5-1.31 2.99-2.54 4.09l.01-.01zM12 7.25c-.15-2.23 1.66-4.07 3.74-4.25.29 2.58-2.34 4.5-3.74 4.25z" />
                  </svg>
                  Continue with Apple
                </>
              )}
            </motion.button>
          )}

          {/* Forgot Password & Sign Up Links */}
          <div className="mt-6 space-y-3 text-center">
            <div>
              <Link
                href="/forgot-password"
                className="text-brand-harbour hover:text-brand-navy transition-colors text-sm font-medium"
              >
                Forgot password?
              </Link>
            </div>
            {!hideSignUp && (
              <div>
                <p className="text-slate-600">
                  Don't have an account?{" "}
                  <Link
                    href="/signup"
                    className="text-brand-harbour hover:text-brand-navy transition-colors font-medium"
                  >
                    Sign up for free
                  </Link>
                </p>
              </div>
            )}
            <div>
              <p className="text-slate-600">
                {CLIENT_PORTAL_PUBLIC_CTA.invitedLabel}{" "}
                <Link
                  href={CLIENT_PORTAL_PUBLIC_CTA.href}
                  className="text-brand-harbour hover:text-brand-navy transition-colors font-medium"
                >
                  {CLIENT_PORTAL_PUBLIC_CTA.label}
                </Link>
              </p>
            </div>
          </div>
        </motion.div>
      </motion.div>
    </div>
  );
}

// RA-8794 — no <Suspense> around the form. /login renders per request (its
// layout reads headers() for the iOS shell verdict), so useSearchParams() has
// its values on the server and needs no boundary. A boundary here made React
// stream the form as a hidden segment and reveal it a frame later; when the
// page hydrated and re-rendered before that reveal, React rendered its own
// copy of the form and the page briefly held two #email fields (Sketch E2E
// ios-billing-gates: "locator('#email') resolved to 2 elements"). If this route ever becomes static,
// `next build` fails on the missing boundary instead of shipping that race.
export default function LoginPage() {
  return (
    <MarketingShell chrome={false}>
      <LoginForm />
    </MarketingShell>
  );
}
