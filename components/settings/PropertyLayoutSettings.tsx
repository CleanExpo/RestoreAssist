"use client";

import { useEffect, useState } from "react";

type Provider = "GEOSCAPE" | "LINZ";
interface Connection {
  provider: Provider;
  status: string;
  maskedKey: string;
}

const OPTIONS = [
  {
    title: "Scan the rooms with your phone",
    body:
      "On site, open the job's sketch and tap Scan room on an iPhone or iPad with LiDAR. You get measured rooms, doors and windows in a few minutes. Free.",
  },
  {
    title: "Building outline from the address",
    body:
      "Tap Look up this property on the job. RestoreAssist finds the building's outline on OpenStreetMap, free, and starts your sketch from it. It's a starting point, not a survey: confirm the walls on site. Credit: © OpenStreetMap contributors.",
  },
  {
    title: "The homeowner's own plan",
    body:
      "Your client can share a plan they hold through their portal link, with their consent recorded. You choose whether to use it, and RestoreAssist redraws it as your own rooms.",
  },
] as const;

const OPTIONAL: Record<Provider, { title: string; body: string }> = {
  LINZ: {
    title: "LINZ building outlines (New Zealand, free key)",
    body:
      "For New Zealand jobs you can add your own free LINZ Data Service key for official building outlines. Without it, New Zealand jobs use OpenStreetMap.",
  },
  GEOSCAPE: {
    title: "Geoscape (optional, paid on your own account)",
    body:
      "If your business already has a Geoscape account, add its key to get outlines plus roof height and estimated storeys for Australian jobs. Geoscape bills you directly; RestoreAssist never uses it without your key.",
  },
};

export function PropertyLayoutSettings() {
  const [connections, setConnections] = useState<Connection[]>([]);
  const [drafts, setDrafts] = useState<Record<Provider, string>>({ LINZ: "", GEOSCAPE: "" });
  const [message, setMessage] = useState("");

  async function load() {
    const res = await fetch("/api/workspace/property-data-connections");
    if (res.ok) setConnections(((await res.json()) as { data: Connection[] }).data);
  }
  useEffect(() => {
    void load();
  }, []);

  async function save(provider: Provider) {
    setMessage("");
    const res = await fetch("/api/workspace/property-data-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider, apiKey: drafts[provider] }),
    });
    setMessage(res.ok ? "Key saved." : "Couldn't save that key. Only owners and managers can add keys.");
    if (res.ok) {
      setDrafts((d) => ({ ...d, [provider]: "" }));
      await load();
    }
  }

  async function remove(provider: Provider) {
    const res = await fetch("/api/workspace/property-data-connections", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider }),
    });
    if (res.ok) await load();
  }

  return (
    <div className="space-y-6">
      <ul className="space-y-3">
        {OPTIONS.map(({ title, body }) => (
          <li key={title} className="rounded-lg border p-4">
            <div>
              <h2 className="text-sm font-semibold">{title}</h2>
              <p className="text-sm text-muted-foreground">{body}</p>
            </div>
          </li>
        ))}
      </ul>

      <details className="rounded-lg border p-4">
        <summary className="cursor-pointer text-sm font-semibold">
          Optional sources on your own account
        </summary>
        <div className="mt-3 space-y-4">
          {(Object.keys(OPTIONAL) as Provider[]).map((provider) => {
            const saved = connections.find(
              (c) => c.provider === provider && c.status === "ACTIVE",
            );
            return (
              <div key={provider} className="space-y-2">
                <h3 className="text-sm font-medium">{OPTIONAL[provider].title}</h3>
                <p className="text-sm text-muted-foreground">{OPTIONAL[provider].body}</p>
                {saved ? (
                  <p className="text-sm">
                    Key saved: <span className="font-mono">{saved.maskedKey}</span>{" "}
                    <button type="button" className="underline" onClick={() => remove(provider)}>
                      Remove
                    </button>
                  </p>
                ) : (
                  <div className="flex gap-2">
                    <input
                      type="password"
                      aria-label={`${provider} API key`}
                      value={drafts[provider]}
                      onChange={(e) => setDrafts((d) => ({ ...d, [provider]: e.target.value }))}
                      placeholder="Paste your API key"
                      className="flex-1 rounded-md border px-3 py-2 text-sm"
                    />
                    <button
                      type="button"
                      disabled={!drafts[provider].trim()}
                      onClick={() => save(provider)}
                      className="rounded-md border px-3 py-2 text-sm disabled:opacity-40"
                    >
                      Save key
                    </button>
                  </div>
                )}
              </div>
            );
          })}
          {message && <p role="status" className="text-sm">{message}</p>}
        </div>
      </details>
    </div>
  );
}
