"use client";

import { useContext, useEffect, useState } from "react";
import { ChromeX } from "@/components/brand/chrome-icons";
import { SimpleWorkspaceContext } from "@/app/dashboard/simple-workspace-context";

const STORAGE_KEY = "ra-simple-mode-explore-dismissed";

/**
 * Simple mode, home page only: says where the rest of the app is. Once
 * dismissed it stays dismissed on this device.
 */
export function SimpleModeExploreBanner() {
  const workspace = useContext(SimpleWorkspaceContext);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    try {
      setVisible(localStorage.getItem(STORAGE_KEY) !== "1");
    } catch {
      setVisible(true);
    }
  }, []);

  if (!workspace || !visible) return null;

  return (
    <div
      role="region"
      aria-label="Simple workspace"
      className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-brand-mist bg-brand-cloud py-2 pl-4 pr-2 dark:border-white/10 dark:bg-white/5"
    >
      <p className="min-w-0 flex-1 basis-56 text-sm text-brand-slate dark:text-slate-300">
        <span className="font-medium text-brand-navy dark:text-white">
          You are in the Simple workspace.
        </span>{" "}
        Everything is in the side menu. Advanced adds analytics and more tools.
      </p>
      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={workspace.switching}
          onClick={workspace.switchToAdvanced}
          className="min-h-11 rounded-lg border border-black/15 bg-white px-3 text-sm font-medium text-slate-900 hover:bg-slate-50 disabled:opacity-50 dark:border-white/15 dark:bg-white/5 dark:text-white dark:hover:bg-white/10"
        >
          {workspace.switching ? "Saving…" : "Advanced menu"}
        </button>
        <button
          type="button"
          onClick={() => {
            try {
              localStorage.setItem(STORAGE_KEY, "1");
            } catch {
              /* private mode */
            }
            setVisible(false);
          }}
          className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg text-slate-700 hover:bg-black/[0.03] dark:text-slate-300 dark:hover:bg-white/5"
          aria-label="Dismiss"
        >
          <ChromeX className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
