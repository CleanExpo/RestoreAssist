"use client";

/**
 * RA-8776 - shows new recovery codes once. The server keeps only hashes, so
 * this screen is the one chance to save them: it stays until the person ticks
 * the box, and a failed copy or download leaves the codes where they are.
 */

import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import { Button } from "@/components/ui/button";

export function RecoveryCodesPanel({
  codes,
  onSaved,
}: {
  codes: string[];
  onSaved: () => void;
}) {
  const [saved, setSaved] = useState(false);

  // Closing or reloading the tab asks first.
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(codes.join("\n"));
      toast.success("Recovery codes copied");
    } catch {
      toast.error("Could not copy. Write the codes down or download them.");
    }
  };

  const download = () => {
    try {
      const url = URL.createObjectURL(
        new Blob(
          [
            "RestoreAssist recovery codes\nEach code signs you in once.\n\n",
            codes.join("\n"),
            "\n",
          ],
          { type: "text/plain" },
        ),
      );
      const link = document.createElement("a");
      link.href = url;
      link.download = "restoreassist-recovery-codes.txt";
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      toast.error("Could not download. Copy the codes or write them down.");
    }
  };

  return (
    <div className="space-y-4">
      <h3 className="font-semibold">Save your recovery codes</h3>
      <p className="text-sm text-brand-slate dark:text-slate-400">
        Each code signs you in once if you lose your device. They are shown only
        now. Keep them somewhere safe, away from this device.
      </p>
      <ul
        aria-label="Recovery codes"
        className="grid grid-cols-1 gap-2 rounded-lg border border-brand-mist p-4 font-mono text-sm sm:grid-cols-2 dark:border-slate-700"
      >
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" onClick={copy}>
          Copy codes
        </Button>
        <Button type="button" variant="outline" onClick={download}>
          Download codes
        </Button>
      </div>
      <label className="flex min-h-11 items-center gap-2 text-sm">
        <input
          type="checkbox"
          className="h-5 w-5"
          checked={saved}
          onChange={(e) => setSaved(e.target.checked)}
        />
        I have saved these codes
      </label>
      <Button type="button" disabled={!saved} onClick={onSaved}>
        Done
      </Button>
    </div>
  );
}
