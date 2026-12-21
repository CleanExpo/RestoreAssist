import type { Metadata } from "next";
import Link from "next/link";
import { MarketingShell } from "@/components/landing/home";
import { CONTAINER } from "@/components/landing/home/motion";
import { publicMcpToolNames } from "@/lib/agent/public-mcp";
import { absoluteTrialUrl } from "@/lib/agent/trial-link";
import { SITE_ORIGIN } from "@/lib/seo/structured-data";

const ENDPOINT = `${SITE_ORIGIN}/api/mcp`;
const CARD = `${SITE_ORIGIN}/.well-known/mcp/server-card.json`;

export const metadata: Metadata = {
  title: "RestoreAssist API — MCP server",
  description:
    "The public RestoreAssist API is a read-only MCP server. It answers product, pricing, FAQ and free-trial questions. No login and no customer data.",
  alternates: { canonical: "/mcp" },
  robots: { index: true, follow: true },
};

export default function McpDocsPage() {
  const tools = publicMcpToolNames();
  return (
    <MarketingShell>
      <div className="border-b border-slate-200/90 bg-[#F3F5F7]">
        <div className={`${CONTAINER} py-14 sm:py-16`}>
          <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-slate-600">
            RestoreAssist API
          </p>
          <h1 className="mt-3 font-[family-name:var(--font-landing-display)] text-3xl font-semibold tracking-tight text-brand-navy sm:text-4xl">
            MCP server
          </h1>
          <p className="mt-4 max-w-2xl text-base leading-relaxed text-slate-600">
            A public, read-only interface for an assistant that needs to
            explain RestoreAssist, quote the current price, or hand someone
            the free trial. It does not sign anyone in and it does not return
            customer or job data.
          </p>

          <h2 className="mt-12 font-[family-name:var(--font-landing-display)] text-xl font-semibold text-brand-navy">
            Endpoint
          </h2>
          <p className="mt-3 text-sm leading-relaxed text-slate-600">
            Streamable HTTP, POST {ENDPOINT}. Discovery card:{" "}
            <a
              href={CARD}
              className="text-brand-harbour underline-offset-2 hover:underline"
            >
              {CARD}
            </a>
            . Requests are limited to 30 a minute per address.
          </p>

          <h2 className="mt-10 font-[family-name:var(--font-landing-display)] text-xl font-semibold text-brand-navy">
            Tools
          </h2>
          <ul className="mt-3 space-y-2 text-sm text-slate-600">
            {tools.map((name) => (
              <li key={name}>
                <code className="text-brand-navy">{name}</code>
              </li>
            ))}
          </ul>

          <h2 className="mt-10 font-[family-name:var(--font-landing-display)] text-xl font-semibold text-brand-navy">
            Free trial
          </h2>
          <p className="mt-3 text-sm leading-relaxed text-slate-600">
            The stable link is{" "}
            <Link
              href="/start"
              className="text-brand-harbour underline-offset-2 hover:underline"
            >
              {absoluteTrialUrl()}
            </Link>
            . It opens the sign-up form, and the trial starts when the account
            is created.
          </p>

          <p className="mt-10 text-sm text-slate-600">
            Agent guide:{" "}
            <a
              href="/llms.txt"
              className="text-brand-harbour underline-offset-2 hover:underline"
            >
              {SITE_ORIGIN}/llms.txt
            </a>
          </p>
        </div>
      </div>
    </MarketingShell>
  );
}
