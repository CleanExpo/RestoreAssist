"use client";

/**
 * RA-1260 — Dashboard → Security (2FA setup)
 *
 * RA-8776 — three states: on, off and unknown. While the state is unknown the
 * page offers neither set up nor turn off. New recovery codes stay on screen
 * until the person says they have saved them.
 */

import { useCallback, useEffect, useState } from "react";
import Image from "next/image";
import { Loader2, Shield, ShieldCheck, Copy, Check } from "lucide-react";
import toast from "react-hot-toast";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiErrorMessage } from "@/lib/api-error-message";
import { NO_PASSWORD_MESSAGE } from "@/lib/auth/two-factor-no-password";
import { RecoveryCodesPanel } from "./RecoveryCodesPanel";

interface SetupResponse {
  otpauthUrl: string;
  qrDataUrl: string;
  manualEntryKey: string;
  pending: string;
}

interface TwoFactorStatus {
  enabled: boolean;
  hasPassword: boolean;
  recoveryCodesLeft: number;
}

/** The status, or null when it could not be read. Never a guess. */
async function readStatus(): Promise<TwoFactorStatus | null> {
  try {
    const res = await fetch("/api/auth/2fa/status", { cache: "no-store" });
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<TwoFactorStatus> | null;
    return typeof data?.enabled === "boolean" &&
      typeof data.hasPassword === "boolean" &&
      typeof data.recoveryCodesLeft === "number"
      ? (data as TwoFactorStatus)
      : null;
  } catch {
    return null;
  }
}

const UNCERTAIN =
  "We could not confirm whether that worked. Check the state shown here before you try again.";

export default function SecurityPage() {
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [status, setStatus] = useState<TwoFactorStatus | null>(null);
  const twoFactorEnabled = status?.enabled === true;

  const [newCodes, setNewCodes] = useState<string[] | null>(null);

  const [setupData, setSetupData] = useState<SetupResponse | null>(null);
  const [startingSetup, setStartingSetup] = useState(false);
  const [verifyCode, setVerifyCode] = useState("");
  const [verifying, setVerifying] = useState(false);

  // The password, or for an account without one a code.
  const [proof, setProof] = useState("");
  const [disabling, setDisabling] = useState(false);
  const [makingCodes, setMakingCodes] = useState(false);

  const [copied, setCopied] = useState(false);

  const reload = useCallback(async () => {
    const next = await readStatus();
    setStatus(next);
    // RA-8813: an account with no password cannot finish set up either.
    if (next?.enabled !== false || !next.hasPassword) setSetupData(null);
    setLoadingStatus(false);
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const handleStartSetup = async () => {
    setStartingSetup(true);
    try {
      const res = await fetch("/api/auth/2fa/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(apiErrorMessage(data) ?? "Failed to start 2FA setup");
        // 409: it was turned on elsewhere, for example in another tab.
        if (res.status === 409) await reload();
        return;
      }
      if (!data.manualEntryKey || !data.pending) {
        toast.error("Failed to start 2FA setup");
        return;
      }
      setSetupData(data as SetupResponse);
    } catch {
      toast.error("Network error. Please try again.");
    } finally {
      setStartingSetup(false);
    }
  };

  const handleVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!setupData) return;
    if (!/^\d{6}$/.test(verifyCode)) {
      toast.error("Enter the 6-digit code from your authenticator");
      return;
    }
    setVerifying(true);
    try {
      const res = await fetch("/api/auth/2fa/enable", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: verifyCode,
          pending: setupData.pending,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(apiErrorMessage(data) ?? "Verification failed");
        if (res.status === 409) await reload();
        return;
      }
      setVerifyCode("");
      setSetupData(null);
      showNewCodes(data.recoveryCodes);
      toast.success("Two-factor authentication enabled");
      await reload();
    } catch {
      toast.error(UNCERTAIN);
      await reload();
    } finally {
      setVerifying(false);
    }
  };

  const showNewCodes = (codes: unknown) => {
    if (Array.isArray(codes) && codes.length > 0) {
      setNewCodes(codes as string[]);
      return;
    }
    toast.error(
      "Your recovery codes did not arrive. Make new recovery codes below.",
    );
  };

  const proofBody = () =>
    JSON.stringify(
      status?.hasPassword ? { currentPassword: proof } : { code: proof.trim() },
    );

  const handleDisable = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!proof) {
      toast.error(
        status?.hasPassword ? "Enter your current password" : "Enter a code",
      );
      return;
    }
    setDisabling(true);
    try {
      const res = await fetch("/api/auth/2fa/disable", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: proofBody(),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(apiErrorMessage(data) ?? "Failed to disable 2FA");
        if (res.status === 409) await reload();
        return;
      }
      toast.success("Two-factor authentication disabled");
      setProof("");
      await reload();
    } catch {
      toast.error(UNCERTAIN);
      await reload();
    } finally {
      setDisabling(false);
    }
  };

  const handleNewCodes = async () => {
    if (!proof) {
      toast.error(
        status?.hasPassword ? "Enter your current password" : "Enter a code",
      );
      return;
    }
    setMakingCodes(true);
    try {
      const res = await fetch("/api/auth/2fa/recovery-codes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: proofBody(),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(apiErrorMessage(data) ?? "Failed to make recovery codes");
        if (res.status === 409) await reload();
        return;
      }
      setProof("");
      showNewCodes(data.recoveryCodes);
      await reload();
    } catch {
      toast.error(UNCERTAIN);
      await reload();
    } finally {
      setMakingCodes(false);
    }
  };

  const handleCopyKey = async () => {
    if (!setupData) return;
    try {
      await navigator.clipboard.writeText(setupData.manualEntryKey);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Clipboard unavailable");
    }
  };

  if (loadingStatus) {
    return (
      <div className="flex items-center justify-center py-12 text-brand-slate dark:text-slate-400">
        <Loader2 className="h-5 w-5 animate-spin mr-2" /> Loading…
      </div>
    );
  }

  return (
    <div className="max-w-9xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold flex items-center gap-2">
          <Shield className="h-6 w-6 text-brand-harbour-700 dark:text-brand-harbour-400" aria-hidden />
          Security
        </h1>
        <p className="text-sm text-brand-slate dark:text-slate-400 mt-1">
          Keep your account safe with two-factor authentication.
        </p>
      </div>

      <div className="rounded-xl border border-brand-mist dark:border-slate-800 bg-white dark:bg-slate-900/50 p-6 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <h2 className="text-lg font-semibold flex items-center gap-2">
              {twoFactorEnabled ? (
                <>
                  <ShieldCheck
                    className="h-5 w-5 text-success"
                    aria-hidden
                  />
                  Two-factor authentication is on
                </>
              ) : !status ? (
                "We could not check your two-factor setting"
              ) : (
                <>
                  <Shield className="h-5 w-5 text-brand-slate dark:text-slate-400" aria-hidden />
                  Two-factor authentication is off
                </>
              )}
            </h2>
            <p className="text-sm text-brand-slate dark:text-slate-400">
              When it is on, signing in on the web asks for a 6-digit code from
              your authenticator app. The phone app does not accept accounts
              with two-factor authentication on.
            </p>
          </div>
        </div>

        {newCodes && (
          <RecoveryCodesPanel
            codes={newCodes}
            onSaved={() => setNewCodes(null)}
          />
        )}

        {!newCodes && !status && (
          <div className="space-y-3">
            <p className="text-sm text-brand-slate dark:text-slate-400">
              Nothing has been changed by this check. Please try again before
              you change anything.
            </p>
            <Button
              variant="outline"
              onClick={() => {
                setLoadingStatus(true);
                void reload();
              }}
            >
              Try again
            </Button>
          </div>
        )}

        {!newCodes && status?.enabled === false && !status.hasPassword && (
          <p className="text-sm text-brand-slate dark:text-slate-400">
            {NO_PASSWORD_MESSAGE}
          </p>
        )}

        {!newCodes &&
          status?.enabled === false &&
          status.hasPassword &&
          !setupData && (
            <Button
              onClick={handleStartSetup}
              disabled={startingSetup}
              className="bg-gradient-to-r from-blue-600 to-brand-harbour-600 text-white hover:from-blue-700 hover:to-brand-harbour-700"
            >
              {startingSetup ? (
                <>
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" /> Preparing…
                </>
              ) : (
                "Set up 2FA"
              )}
            </Button>
          )}

        {!newCodes && status?.enabled === false && status.hasPassword && setupData && (
          <div className="space-y-4 rounded-lg bg-white dark:bg-slate-800/50 p-4">
            <div className="space-y-2">
              <p className="text-sm text-brand-slate dark:text-slate-300">
                <strong>Step 1.</strong> Scan this QR with Google Authenticator,
                1Password, Authy, or similar:
              </p>
              <div className="bg-white p-3 rounded-lg inline-block">
                <Image
                  src={setupData.qrDataUrl}
                  alt="2FA QR code"
                  width={192}
                  height={192}
                  unoptimized
                />
              </div>
              <div className="text-xs text-brand-slate dark:text-slate-400 space-y-1">
                <p>Can't scan? Enter this key manually:</p>
                <div className="flex items-center gap-2">
                  <code className="bg-white dark:bg-slate-900 px-2 py-1 rounded text-brand-navy dark:text-slate-200 font-mono text-xs">
                    {setupData.manualEntryKey}
                  </code>
                  <button
                    onClick={handleCopyKey}
                    className="text-brand-harbour-700 dark:text-brand-harbour-400 hover:text-brand-harbour-700 dark:hover:text-brand-harbour-300"
                    aria-label="Copy key"
                  >
                    {copied ? (
                      <Check className="h-4 w-4" />
                    ) : (
                      <Copy className="h-4 w-4" />
                    )}
                  </button>
                </div>
              </div>
            </div>

            <form method="post" onSubmit={handleVerify} className="space-y-3">
              <div className="space-y-2">
                <Label htmlFor="verifyCode">
                  <strong>Step 2.</strong> Enter the 6-digit code the app shows:
                </Label>
                <Input
                  id="verifyCode"
                  value={verifyCode}
                  onChange={(e) =>
                    setVerifyCode(e.target.value.replace(/\s/g, ""))
                  }
                  placeholder="123 456"
                  inputMode="numeric"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  required
                  autoFocus
                  autoComplete="one-time-code"
                />
              </div>
              <div className="flex gap-2">
                <Button
                  type="submit"
                  disabled={verifying}
                  className="bg-gradient-to-r from-blue-600 to-brand-harbour-600 text-white"
                >
                  {verifying ? (
                    <>
                      <Loader2 className="h-4 w-4 mr-2 animate-spin" />{" "}
                      Verifying…
                    </>
                  ) : (
                    "Verify & turn on"
                  )}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setSetupData(null);
                    setVerifyCode("");
                  }}
                >
                  Cancel
                </Button>
              </div>
            </form>
          </div>
        )}

        {!newCodes && status && twoFactorEnabled && (
          <form method="post" onSubmit={handleDisable} className="space-y-3">
            <Alert>
              <AlertDescription className="text-sm">
                <p>
                  You have {status.recoveryCodesLeft} recovery{" "}
                  {status.recoveryCodesLeft === 1 ? "code" : "codes"} left. Each
                  one signs you in once if you lose your device. If you do not
                  have them saved, make new ones now. Your old codes then stop
                  working.
                </p>
              </AlertDescription>
            </Alert>
            <div className="space-y-2">
              <Label htmlFor="twoFactorProof">
                {status.hasPassword
                  ? "Current password"
                  : "Code from your authenticator app, or a recovery code"}
              </Label>
              <Input
                id="twoFactorProof"
                type={status.hasPassword ? "password" : "text"}
                value={proof}
                onChange={(e) => setProof(e.target.value)}
                autoComplete={
                  status.hasPassword ? "current-password" : "one-time-code"
                }
                required
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={handleNewCodes}
                disabled={makingCodes || disabling}
              >
                Make new recovery codes
              </Button>
              <Button
                type="submit"
                variant="destructive"
                disabled={disabling || makingCodes}
              >
                {disabling ? (
                  <>
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" /> Disabling…
                  </>
                ) : (
                  "Disable 2FA"
                )}
              </Button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
