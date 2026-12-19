// @vitest-environment jsdom
/**
 * D-023: a technician cannot send a client portal link, so no screen may offer
 * one that the server will refuse.
 */
import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Suspense } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "r1" }),
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/dashboard",
}));

import PortalInvitationSection from "@/components/dashboard/PortalInvitationSection";
import ClientPortalPage from "@/app/dashboard/clients/[id]/portal/page";
import ReportSharePage from "@/app/dashboard/reports/[id]/share/page";

const NOTE = /only an owner or manager can send/i;
const SEND = /send|generate share link|copy link/i;

function serve(canInvite: boolean) {
  const pending = {
    id: "inv_1",
    email: "c@client.com.au",
    status: "PENDING",
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    acceptedAt: null,
    createdAt: new Date().toISOString(),
    ...(canInvite ? { token: "TOK" } : {}),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const body = url.includes("/api/portal/invitations")
        ? { invitations: [pending], canInvite }
        : url.includes("share-access")
          ? { data: [], grants: [] }
          : { id: "x1", name: "Sam", email: "c@client.com.au", title: "Report", clientId: "c1" };
      return new Response(JSON.stringify(body), { status: 200 });
    }),
  );
}

const SCREENS: [string, () => React.ReactElement][] = [
  ["the client page", () => <PortalInvitationSection clientId="c1" clientEmail="c@client.com.au" clientName="Sam" />],
  ["the client portal page", () => <ClientPortalPage params={Promise.resolve({ id: "c1" })} />],
  ["the report share page", () => <ReportSharePage />],
];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("client link buttons follow the server's answer", () => {
  it.each(SCREENS)("%s offers no send, resend or copy to a technician", async (_name, screenOf) => {
    serve(false);
    await act(async () => {
      render(<Suspense fallback="loading">{screenOf()}</Suspense>);
    });
    expect(await screen.findByText(NOTE)).toBeInTheDocument();
    expect(screen.queryAllByRole("button", { name: SEND })).toEqual([]);
    expect(document.body.innerHTML).not.toContain("token=");
  });

  it.each(SCREENS)("%s still offers it to an owner or manager", async (_name, screenOf) => {
    serve(true);
    await act(async () => {
      render(<Suspense fallback="loading">{screenOf()}</Suspense>);
    });
    expect((await screen.findAllByRole("button", { name: SEND })).length).toBeGreaterThan(0);
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
  });

  it("the job page passes the server's moneyWithheld to all three places", () => {
    const page = readFileSync(join(process.cwd(), "app/dashboard/inspections/[id]/page.tsx"), "utf8");
    expect(page).toMatch(/<ClientPortalLinkButton[^>]*moneyWithheld=\{moneyWithheld\}/);
    expect(page).toMatch(/<PortalInvitePanel[^>]*moneyWithheld=\{moneyWithheld\}/);
    expect(page).toMatch(/\{!moneyWithheld && \(\s*<Button[^>]*onClick=\{handleShareWithClient\}/);
  });
});
