"use client";

import { useState } from "react";
import { useSession } from "next-auth/react";
import { Button } from "@/components/ui/button";
import { forgetInterviewCopies } from "@/lib/interview/device-copies";
import { signOutAndConfirm, StillSignedInError } from "@/lib/oauth-native";
import { TRIAL_SEAT_ENDED_MESSAGE } from "@/lib/billing/trial-seat-copy";

export default function SeatRequiredPage() {
  const { update } = useSession();
  const [leaving, setLeaving] = useState<"no" | "trying" | "still in" | "not known">("no");
  return (
    <main className="mx-auto max-w-md space-y-4 p-8 text-center">
      <h1 className="text-xl font-semibold">Your seat needs paying for</h1>
      <p className="text-sm">{TRIAL_SEAT_ENDED_MESSAGE}</p>
      <div className="flex justify-center gap-2">
        <Button
          onClick={async () => {
            await update();
            window.location.assign("/dashboard");
          }}
        >
          Check again
        </Button>
        <Button
          variant="outline"
          disabled={leaving === "trying"}
          onClick={async () => {
            setLeaving("trying");
            try {
              await signOutAndConfirm();
            } catch (error) {
              // Perhaps still signed in, so what they typed stays too.
              setLeaving(error instanceof StillSignedInError ? "still in" : "not known");
              return;
            }
            forgetInterviewCopies();
            window.location.assign("/login");
          }}
        >
          Sign out
        </Button>
      </div>
      {(leaving === "still in" || leaving === "not known") && (
        <p role="alert" className="text-sm text-destructive">
          {leaving === "still in"
            ? "You are still signed in. Try again."
            : "We could not tell whether you were signed out. Check your connection, then try again."}
        </p>
      )}
    </main>
  );
}
