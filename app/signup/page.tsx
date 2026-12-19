"use client";

import { useState, useEffect } from "react";
import { signIn } from "next-auth/react";
import { signInWithOAuth } from "@/lib/oauth-native";
import { isCapacitorIOS } from "@/lib/capacitor";
import { useServerIosShell } from "@/components/capacitor/ShellPlatformProvider";
import Link from "next/link";
import { motion } from "framer-motion";
import {
  Eye,
  EyeOff,
  Mail,
  Lock,
  User,
  ArrowRight,
  Info,
  ChevronDown,
  ChevronUp,
  Key,
} from "lucide-react";
import { apiErrorMessage } from "@/lib/api-error-message";
import { reservedEmailSignUpMessage } from "@/lib/auth/reserved-email-user-message";
import { notifyError, notifySuccess } from "@/lib/notify";
import { PRICING_CONFIG } from "@/lib/pricing";
import {
  PUBLIC_TRIAL_PATH,
  SIGNUP_KEY_NOTE_BODY,
  SIGNUP_KEY_NOTE_TITLE,
  afterTrialPlanNote,
  signupNoJsFallbackText,
} from "@/lib/signup-pricing-honesty";
import { MarketingShell } from "@/components/landing/home";
import { CONTAINER, FONT_DISPLAY } from "@/components/landing/home/motion";

export default function SignupPage() {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState("");
  const [shouldRedirect, _setShouldRedirect] = useState(false);
  const [showInfo, setShowInfo] = useState(false);
  // RA-1255: ToS + Privacy acceptance required for AU consumer law compliance
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  // Track whether we're inside the iOS Capacitor shell. Used to render
  // the Apple Sign-In button via the native plugin path (iOS doesn't
  // need NEXT_PUBLIC_APPLE_SIGNIN_ENABLED because the native plugin
  // verifies via Apple's JWKS, not the web Service ID + .p8 secret).
  const [isIOS, setIsIOS] = useState(false);
  const [shellChecked, setShellChecked] = useState(false);

  useEffect(() => {
    setIsIOS(isCapacitorIOS());
    setShellChecked(true);
  }, []);

  // Apple 3.1.1: there is no web sign-up inside the iOS shell. The server
  // verdict (request user-agent, see BillingGate) covers current shells.
  // Older shells send no token, so the form also waits for the client
  // check: it is never in the server HTML.
  const iosShell = useServerIosShell() === true || isIOS;
  useEffect(() => {
    if (iosShell) window.location.replace("/login");
  }, [iosShell]);

  useEffect(() => {
    if (shouldRedirect) {
      const timer = setTimeout(() => {
        window.location.href = "/dashboard";
      }, 1000);
      return () => clearTimeout(timer);
    }
  }, [shouldRedirect]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setError("");

    // Validation
    const reservedMsg = reservedEmailSignUpMessage(email);
    if (reservedMsg) {
      setError(reservedMsg);
      setIsLoading(false);
      return;
    }

    if (password !== confirmPassword) {
      setError("Passwords do not match");
      setIsLoading(false);
      return;
    }

    // RA-1258: NIST SP 800-63B and OWASP 2024 both recommend min 12.
    // 8-char floor let truly weak passwords through. A 12-char floor
    // without composition requirements is better than 8-char + special
    // chars per modern guidance.
    if (password.length < 12) {
      setError("Password must be at least 12 characters");
      setIsLoading(false);
      return;
    }

    // RA-1255: block submission until ToS + Privacy accepted
    if (!acceptedTerms) {
      setError("Please agree to the Terms of Service and Privacy Policy");
      setIsLoading(false);
      return;
    }

    try {
      const response = await fetch("/api/auth/register", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name,
          email,
          password,
          acceptedTerms: true, // server re-validates and stamps timestamp
        }),
      });

      const data = await response.json();

      if (response.ok) {
        // Auto sign in after successful registration — one success toast only.
        const result = await signIn("credentials", {
          email,
          password,
          redirect: false,
          callbackUrl: "/dashboard",
        });

        if (result?.ok) {
          notifySuccess("Welcome to RestoreAssist — let's set up your workspace.");
          // Owners complete the setup wizard before the dashboard (middleware gate).
          window.location.href = "/setup?welcome=1";
        } else {
          notifyError("Account created — please sign in to continue");
          // Send to login with callbackUrl=dashboard so after login they land on dashboard
          setTimeout(() => {
            window.location.href =
              "/login?callbackUrl=" + encodeURIComponent("/dashboard");
          }, 1000);
        }
      } else {
        const message = apiErrorMessage(data) ?? "Registration failed";
        setError(message);
        notifyError(message);
      }
    } catch {
      const message = "An error occurred. Please try again.";
      setError(message);
      notifyError(message);
    } finally {
      setIsLoading(false);
    }
  };

  const handleGoogleSignIn = async () => {
    setIsLoading(true);
    setError("");
    try {
      // RA-1842 Ground 3 — on iOS this opens SFSafariViewController
      // instead of bouncing to Safari proper. Web behaviour unchanged.
      await signInWithOAuth("google", { callbackUrl: "/dashboard?welcome=1" });
    } catch {
      const message = "Google sign-in failed. Please try again.";
      setError(message);
      notifyError(message);
      setIsLoading(false);
    }
  };

  // RA-1842 Ground 2 — Sign in with Apple (Apple guideline 4.8).
  const handleAppleSignIn = async () => {
    setIsLoading(true);
    setError("");
    try {
      await signInWithOAuth("apple", { callbackUrl: "/dashboard?welcome=1" });
    } catch {
      const message = "Apple sign-in failed. Please try again.";
      setError(message);
      notifyError(message);
      setIsLoading(false);
    }
  };

  if (iosShell) {
    return (
      <p className="py-20 text-center text-slate-600" role="status">
        Taking you to sign in…
      </p>
    );
  }

  // The form below only mounts after the shell check. Without JavaScript
  // this first paint is the whole page, so it has to carry the trial facts
  // and a plain link. A normal browser replaces it once the check finishes.
  if (!shellChecked) {
    return (
      <div className={`${CONTAINER} mx-auto max-w-lg py-20 text-center`}>
        <p className="text-base leading-relaxed text-slate-700">
          {signupNoJsFallbackText()}{" "}
          <a href={PUBLIC_TRIAL_PATH} className="text-brand-harbour underline">
            {PUBLIC_TRIAL_PATH}
          </a>
        </p>
      </div>
    );
  }

  return (
    <MarketingShell chrome={false}>
    <div className={`${CONTAINER} flex justify-center py-14 sm:py-20`}>
      {/* Vercel BotID protects /api/auth/register — mounted once in the root
          layout <head> (RA-1286), not here. */}
      <motion.div
        initial={{ opacity: 1, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.6 }}
        className="w-full max-w-md"
      >
        {/* Logo */}
        <div className="mb-6 text-center">
          <motion.h1
            className={`${FONT_DISPLAY} mb-2 text-3xl font-semibold tracking-[-0.03em] text-brand-navy sm:text-4xl`}
          >
            RestoreAssist
          </motion.h1>
          <p className="text-slate-600">Create your account</p>
          <p className="mt-2 text-sm text-slate-500">
            {PRICING_CONFIG.free.trialDays}-day free trial ·{" "}
            {PRICING_CONFIG.free.trialReportCredits} report credits · No credit
            card required
          </p>
        </div>

        {/* RA-7549 — Basic works without BYOK; provider charges are opt-in. */}
        <motion.div
          initial={{ opacity: 1, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.6, delay: 0.08 }}
          className="mb-4 bg-brand-harbour-50 border border-brand-harbour-200 rounded-xl p-4"
          role="note"
          aria-label={SIGNUP_KEY_NOTE_TITLE}
        >
          <div className="flex items-start gap-3">
            <Key className="w-5 h-5 text-brand-harbour mt-0.5 shrink-0" />
            <div>
              <p className="text-brand-navy font-semibold text-sm">
                {SIGNUP_KEY_NOTE_TITLE}
              </p>
              <p className="text-slate-600 text-xs mt-1 leading-relaxed">
                {SIGNUP_KEY_NOTE_BODY} {afterTrialPlanNote()}
              </p>
            </div>
          </div>
        </motion.div>

        {/* Information Box */}
        <motion.div
          initial={{ opacity: 1, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.6, delay: 0.1 }}
          className="mb-6 bg-brand-harbour/8 border border-brand-harbour/20 rounded-xl p-4"
        >
          <button
            type="button"
            onClick={() => setShowInfo(!showInfo)}
            className="w-full flex items-center justify-between text-left"
          >
            <div className="flex items-center gap-2">
              <Info className="w-5 h-5 text-brand-harbour" />
              <span className="text-brand-harbour font-medium">
                What you'll need after signup
              </span>
            </div>
            {showInfo ? (
              <ChevronUp className="w-5 h-5 text-brand-harbour" />
            ) : (
              <ChevronDown className="w-5 h-5 text-brand-harbour" />
            )}
          </button>

          {showInfo && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0 }}
              className="mt-4 space-y-3 text-sm text-slate-600"
            >
              <div>
                <p className="font-semibold text-brand-navy mb-1">
                  1. Start Creating Reports ({PRICING_CONFIG.free.trialDays}-Day
                  Free Trial)
                </p>
                <p className="text-slate-600">
                  Get started immediately with{" "}
                  {PRICING_CONFIG.free.trialReportCredits} free report credits,
                  valid for {PRICING_CONFIG.free.trialDays} days. Basic reports
                  work without pasting an API key. Provider charges apply only
                  if you add your own Anthropic or OpenAI key later.
                </p>
              </div>

              <div>
                <p className="font-semibold text-brand-navy mb-1">
                  2. Upgrade for Premium Features
                </p>
                <p className="text-slate-600 mb-2">
                  Unlock powerful features when you're ready:
                </p>
                <ul className="list-disc list-inside space-y-1 text-slate-600 ml-2">
                  {/*
                    This list previously opened with "Unlimited Quick Fill
                    (AI-powered form auto-fill)", which was wrong twice over and
                    is the same defect just corrected on /pricing:
                      - Not an upgrade. app/api/user/quick-fill-credits/route.ts
                        returns hasUnlimited: true for isTrialWithinPeriod
                        exactly as it does for ACTIVE, so a trial user already
                        has it. What paying buys is that it KEEPS working once
                        the trial window closes.
                      - Not AI-powered. The shipped Quick Fill copies hardcoded
                        scenario data; generateQuickFillData
                        (lib/deepseek-api.ts:74) has zero callers in the repo.
                  */}
                  <li>Quick Fill stays unlimited after your trial ends</li>
                  <li>Enhanced & Optimised report types</li>
                  <li>PDF upload and processing</li>
                  <li>Full profile and pricing configuration</li>
                </ul>
              </div>

              <div>
                <p className="font-semibold text-brand-navy mb-1">
                  3. Optional: Setup Business Profile
                </p>
                <p className="text-slate-600">
                  Add your business details to personalise your reports. Takes about 3 minutes.
                </p>
              </div>

              <div>
                <p className="font-semibold text-brand-navy mb-1">
                  4. Optional: Configure Pricing
                </p>
                <p className="text-slate-600">
                  Set your company's rates for accurate cost estimates.
                </p>
              </div>

              <div>
                <p className="font-semibold text-brand-navy mb-1">
                  5. Optional: Add Your Own AI Key
                </p>
                <p className="text-slate-600">
                  Not required for Basic reports on the trial. Add your own
                  Anthropic or OpenAI key in{" "}
                  <span className="font-medium text-brand-navy">
                    Settings → AI Providers
                  </span>{" "}
                  when you want usage billed to your account — that provider
                  charges you directly, at their rates.
                </p>
              </div>

              <div className="pt-2 border-t border-brand-harbour/15">
                <p className="text-xs text-slate-600">
                  <strong>Tip:</strong> You can complete these steps after
                  signing up. We'll guide you through the process!
                </p>
              </div>
            </motion.div>
          )}
        </motion.div>

        {/* Signup Form */}
        <motion.div
          initial={{ opacity: 1, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.6, delay: 0.2 }}
          className="bg-white border border-slate-200/90 rounded-2xl p-8 shadow-[0_1px_3px_rgba(15,23,42,0.04)]"
        >
          <form method="post" onSubmit={handleSubmit} className="space-y-6">
            {/* Name Field */}
            <div>
              <label
                htmlFor="name"
                className="block text-sm font-medium text-brand-navy mb-2"
              >
                Full Name
              </label>
              <div className="relative">
                <User
                  size={20}
                  className="absolute left-3 top-1/2 transform -translate-y-1/2 text-slate-600"
                />
                <input
                  id="name"
                  type="text"
                  name="name"
                  autoComplete="name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full pl-10 pr-4 py-3 bg-white border border-slate-200 rounded-xl text-brand-navy placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-brand-harbour/25 focus:border-brand-harbour transition-all duration-300"
                  placeholder="Enter your full name"
                  required
                />
              </div>
            </div>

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
                  autoComplete="email"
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
                  aria-describedby="password-hint"
                  type={showPassword ? "text" : "password"}
                  name="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full pl-10 pr-12 py-3 bg-white border border-slate-200 rounded-xl text-brand-navy placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-brand-harbour/25 focus:border-brand-harbour transition-all duration-300"
                  placeholder="Create a password"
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
              <p id="password-hint" className="mt-2 text-sm text-slate-600">
                At least 12 characters. A short sentence works well.{" "}
                <span
                  aria-live="polite"
                  className={password.length >= 12 ? "font-medium text-green-700" : undefined}
                >
                  {password.length >= 12
                    ? `${password.length} characters — minimum met`
                    : `${password.length} of 12 characters`}
                </span>
              </p>
            </div>

            {/* Confirm Password Field */}
            <div>
              <label
                htmlFor="confirmPassword"
                className="block text-sm font-medium text-brand-navy mb-2"
              >
                Confirm Password
              </label>
              <div className="relative">
                <Lock
                  size={20}
                  className="absolute left-3 top-1/2 transform -translate-y-1/2 text-slate-600"
                />
                <input
                  id="confirmPassword"
                  type={showConfirmPassword ? "text" : "password"}
                  name="confirmPassword"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  className="w-full pl-10 pr-12 py-3 bg-white border border-slate-200 rounded-xl text-brand-navy placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-brand-harbour/25 focus:border-brand-harbour transition-all duration-300"
                  placeholder="Confirm your password"
                  required
                />
                <button
                  type="button"
                  aria-label={
                    showConfirmPassword
                      ? "Hide confirm password"
                      : "Show confirm password"
                  }
                  onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                  className="absolute right-1 top-1/2 flex min-h-[44px] min-w-[44px] -translate-y-1/2 items-center justify-center p-3 text-slate-500 transition-colors hover:text-brand-navy"
                >
                  {showConfirmPassword ? (
                    <EyeOff size={20} />
                  ) : (
                    <Eye size={20} />
                  )}
                </button>
              </div>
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

            {/* RA-1255: ToS + Privacy Policy acceptance */}
            <label className="flex items-start gap-2 text-sm text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={acceptedTerms}
                onChange={(e) => setAcceptedTerms(e.target.checked)}
                className="mt-1 h-4 w-4 rounded border-slate-300 bg-white text-brand-harbour focus:ring-brand-harbour focus:ring-offset-white"
                required
              />
              <span>
                I agree to the{" "}
                <Link
                  href="/terms"
                  target="_blank"
                  className="text-brand-harbour hover:text-brand-navy underline"
                >
                  Terms of Service
                </Link>{" "}
                and{" "}
                <Link
                  href="/privacy"
                  target="_blank"
                  className="text-brand-harbour hover:text-brand-navy underline"
                >
                  Privacy Policy
                </Link>
                .
              </span>
            </label>

            <p className="text-sm text-slate-600">
              The terms box must be ticked before you can create an account.
            </p>

            {/* Submit Button */}
            <motion.button
              type="submit"
              disabled={isLoading || !acceptedTerms}
              aria-describedby={acceptedTerms ? undefined : "terms-hint"}
              className="w-full py-3.5 bg-brand-navy rounded-xl font-semibold text-white hover:bg-brand-navy-hover transition-colors duration-200 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
              whileHover={{ scale: 1.02 }}
              whileTap={{ scale: 0.98 }}
              style={{ fontFamily: "var(--font-landing-display), Outfit, sans-serif" }}
            >
              {isLoading ? (
                <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
              ) : (
                <>
                  Create Account
                  <ArrowRight size={20} />
                </>
              )}
            </motion.button>
            {!acceptedTerms && (
              <p id="terms-hint" aria-live="polite" className="text-center text-sm text-slate-600">
                Tick the box above to create your account.
              </p>
            )}
          </form>

          {/* Third-party auth (Google + Apple). Always rendered now that
              native iOS sign-in is wired end-to-end via @capgo/capacitor-social-login
              (RA-2073 / RA-2076). Apple guideline 4.8 is satisfied because
              SiwA is a peer button to Google. */}
          {/* Divider */}
          <div className="my-6 flex items-center">
            <div className="flex-1 border-t border-slate-200" />
            <span className="px-4 text-slate-600 text-sm">or</span>
            <div className="flex-1 border-t border-slate-200" />
          </div>

          {/* Google Sign In */}
          <motion.button
            type="button"
            onClick={handleGoogleSignIn}
            disabled={isLoading}
            className="w-full py-3 bg-white border border-slate-200 rounded-xl font-medium text-brand-navy hover:bg-slate-50 transition-colors duration-200 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-3"
            whileHover={{ scale: 1.02 }}
            whileTap={{ scale: 0.98 }}
            style={{ fontFamily: "var(--font-landing-display), Outfit, sans-serif" }}
          >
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
            Continue with Google
          </motion.button>

          {/* Sign in with Apple (Apple guideline 4.8). Shown when:
              - iOS Capacitor shell: native plugin verifies the JWT via Apple's
                JWKS — no Service ID + .p8 secret needed server-side.
              - Web: requires NEXT_PUBLIC_APPLE_SIGNIN_ENABLED=true AND the
                APPLE_CLIENT_ID + APPLE_CLIENT_SECRET pair configured for the
                NextAuth AppleProvider. */}
          {(isIOS ||
            process.env.NEXT_PUBLIC_APPLE_SIGNIN_ENABLED === "true") && (
            <motion.button
              onClick={handleAppleSignIn}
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

          {/* Sign In Link */}
          <div className="mt-6 text-center">
            <p className="text-slate-600">
              Already have an account?{" "}
              <Link
                href="/login"
                className="text-brand-harbour hover:text-brand-navy transition-colors font-medium"
              >
                Sign in
              </Link>
            </p>
          </div>
        </motion.div>
      </motion.div>
    </div>
    </MarketingShell>
  );
}
