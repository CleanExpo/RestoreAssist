/**
 * Claims index — RA-1704.
 *
 * Lists ClaimProgress rows the current user has access to. Server-rendered.
 * Tenancy (RA-8043): an admin sees their business's reports through
 * resolveTotalsReach, which never spans businesses; anyone else sees their own.
 */

import { createHash } from "node:crypto";
import { madeElsewhere, ownRecords } from "@/lib/auth/own-records";
import { redirect } from "next/navigation";
import { getServerSession, type Session } from "next-auth";
import { authOptions } from "@/lib/auth";
import { businessWork, resolveTotalsReach } from "@/lib/auth/assert-tenancy";
import { prisma } from "@/lib/prisma";
import { ClaimState, type Prisma } from "@prisma/client";
import Link from "next/link";
import { FolderKanban } from "lucide-react";
import { DashboardListPageHeader } from "@/app/dashboard/components/DashboardListPageHeader";
import { SimpleDashboardPageFrame } from "@/app/dashboard/components/SimpleDashboardPageFrame";
import { LocalDate } from "@/components/ui/local-date";
import { ADVANCED_WORKSPACE_EYEBROW } from "@/lib/dashboard/simple-dashboard-theme";
import { workspaceHubLinks } from "@/lib/dashboard/workspace-secondary-links";

export const metadata = {
  title: "Claims — RestoreAssist",
};

export const dynamic = "force-dynamic";

const PAGE_SIZE = 100;
/** The demo job every new account is given is not a claim. */
const OWN_JOBS = { isSample: false };
const BOARD_CARDS = 6;

const allStates = Object.values(ClaimState);
const BOARD_COLUMNS = [
  { state: "INTAKE", label: "Intake", states: allStates.filter((s) => s === "INTAKE") },
  {
    state: "STABILISATION_ACTIVE",
    label: "Stabilisation",
    states: allStates.filter((s) => s.startsWith("STABILISATION")),
  },
  {
    state: "DRYING_ACTIVE",
    label: "Drying",
    states: allStates.filter(
      (s) => s.startsWith("DRYING") || s.startsWith("SCOPE") || s === "VARIATION_REVIEW",
    ),
  },
  {
    state: "CLOSEOUT",
    label: "Closeout",
    states: allStates.filter(
      (s) => s === "CLOSEOUT" || s.startsWith("INVOICE") || s === "CLOSED",
    ),
  },
  // Every state sits in one column, so the columns add up to the total.
  {
    state: "ON_HOLD",
    label: "On hold, disputed or withdrawn",
    states: allStates.filter(
      (s) => s === "WHS_HOLD" || s === "DISPUTED" || s === "WITHDRAWN",
    ),
  },
];

/**
 * Stands for the order the pages are cut from: which claims there are, and when
 * each last changed. How many there are and the newest change aren't enough: one
 * claim can take another's place, and a save that began earlier can finish later.
 */
async function orderOf(db: Prisma.TransactionClient, where: Prisma.ClaimProgressWhereInput) {
  const order = createHash("sha256");
  const take = 1000;
  let last: string | undefined;
  for (;;) {
    const claims = await db.claimProgress.findMany({
      where,
      select: { id: true, updatedAt: true },
      orderBy: { id: "asc" },
      take,
      ...(last ? { skip: 1, cursor: { id: last } } : {}),
    });
    for (const { id, updatedAt } of claims) order.update(`${id} ${updatedAt.getTime()}\n`);
    if (claims.length < take) return order.digest("hex").slice(0, 32);
    last = claims.at(-1)?.id;
  }
}

/**
 * Every figure, card and row on the page, read as the database stood at one
 * moment: a claim that moves meanwhile can't be counted in one column and shown
 * in another.
 */
async function readClaims(
  db: Prisma.TransactionClient,
  where: Prisma.ClaimProgressWhereInput,
  askedFor: number,
) {
  // Counted in the database, never from the page of rows below, so the figures
  // stay right once a workspace has more claims than one page holds.
  const total = await db.claimProgress.count({ where });
  const order = await orderOf(db, where);
  const openCount = await db.claimProgress.count({ where: { ...where, closedAt: null } });
  const reviewCount = await db.claimProgress.count({
    where: { ...where, managerReviewRequired: true },
  });
  const byState = await db.claimProgress.groupBy({
    by: ["currentState"],
    where,
    _count: { _all: true },
  });
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Number.isInteger(askedFor) ? Math.min(Math.max(askedFor, 1), pageCount) : 1;

  const claims = await db.claimProgress.findMany({
    where,
    select: {
      id: true,
      reportId: true,
      currentState: true,
      version: true,
      closedAt: true,
      managerReviewRequired: true,
      createdAt: true,
      updatedAt: true,
      report: {
        select: {
          id: true,
          propertyAddress: true,
          hazardType: true,
          title: true,
        },
      },
    },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
    skip: (page - 1) * PAGE_SIZE,
    take: PAGE_SIZE,
  });

  const board = [];
  for (const { state, label, states } of BOARD_COLUMNS) {
    board.push({
      state,
      label,
      count: byState
        .filter((row) => states.includes(row.currentState))
        .reduce((sum, row) => sum + row._count._all, 0),
      cards: await db.claimProgress.findMany({
        where: { ...where, currentState: { in: states } },
        select: {
          id: true,
          reportId: true,
          currentState: true,
          report: { select: { propertyAddress: true, title: true } },
        },
        orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
        take: BOARD_CARDS,
      }),
    });
  }

  return { total, openCount, reviewCount, pageCount, page, claims, board, order };
}

/**
 * An admin's whole business: its people's reports, less what they made for
 * another business before joining. Null when they are in no business. Comes
 * with how many people have left whose claims it can't include, so the page can
 * say so. All of it is read through the transaction the claims are read in, so
 * that nobody who joins or leaves meanwhile is in one list and not the other.
 */
async function businessReports(
  session: Session,
  tx: Prisma.TransactionClient,
): Promise<{ reports: Prisma.ReportWhereInput; leftOut: number } | null> {
  const admin = await tx.user.findUnique({
    where: { id: session.user.id },
    select: { organizationId: true, role: true },
  });
  if (admin?.role !== "ADMIN" || !admin.organizationId) return null;
  const work = await businessWork(admin.organizationId, tx);
  const reach = await resolveTotalsReach<Prisma.ReportWhereInput>(session, "read", tx);
  if (!reach.ok) throw new Error(reach.reason);
  const elsewhere = await madeElsewhere(admin.organizationId, tx);
  return {
    reports: { AND: [{ AND: [reach.data, work.reports] }, { NOT: elsewhere }, OWN_JOBS] },
    leftOut: work.leftOut,
  };
}

export default async function ClaimsIndexPage({
  searchParams,
}: {
  searchParams?: Promise<{ page?: string | string[]; order?: string | string[] }>;
} = {}) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) redirect("/login");

  const asked = await searchParams;
  const askedFor = Number(asked?.page);
  const read = (wholeBusiness: boolean) =>
    prisma.$transaction(
      async (tx) => {
        const business = wholeBusiness ? await businessReports(session, tx) : null;
        const report = business?.reports ?? { ...(await ownRecords(session.user.id, tx)), ...OWN_JOBS };
        // Joined to ClaimProgress so the index shows only rows that have a progress
        // record (the rest are read-only reports that haven't entered the lifecycle).
        return { business, ...(await readClaims(tx, { report }, askedFor)) };
      },
      { isolationLevel: "RepeatableRead", maxWait: 10_000, timeout: 20_000 },
    );

  // RA-8043: an admin gets their business's reports; anyone else gets their
  // own. If the business's cannot be worked out, an admin falls back to their
  // own reports, never to every tenant.
  let businessFailed = false;
  const { business, total, openCount, reviewCount, pageCount, page, claims, board, order } =
    await read(true).catch((error: unknown) => {
      console.error("[claims] business reports", error);
      businessFailed = true;
      return read(false);
    });

  // The page before was cut from another order: a claim may have moved past the
  // reader, from a page they hadn't reached to one they had.
  const moved = asked?.order !== undefined && asked.order !== order;
  const pageLink = (to: number) => `/dashboard/claims?page=${to}&order=${order}`;

  return (
    <SimpleDashboardPageFrame className="space-y-6 pb-10 pt-2">
      <DashboardListPageHeader
        eyebrow={ADVANCED_WORKSPACE_EYEBROW}
        title="Claims"
        description={
          businessFailed
            ? "Only your own claims. The rest of the workspace couldn't be loaded; refresh to try again."
            : !business
              ? "Claims from your own reports."
              : business.leftOut === 0
                ? "All claims across the workspace — intake through closeout."
                : `Claims across the workspace, except those made by ${business.leftOut === 1 ? "1 person who has" : `${business.leftOut} people who have`} left. The figures leave those claims out.`
        }
        icon={<FolderKanban className="h-7 w-7 text-brand-harbour-700 dark:text-brand-harbour-400" aria-hidden />}
        secondaryLinks={workspaceHubLinks({ omitHref: "/dashboard/claims" })}
        primaryAction={
          total > 0 ? (
            <div className="flex flex-wrap justify-end gap-2 text-xs">
              <span className="rounded-full border border-brand-mist dark:border-white/20 bg-brand-navy/5 dark:bg-white/5 px-2.5 py-1 text-brand-navy dark:text-white/80">
                {total} total
              </span>
              <span className="rounded-full border border-brand-mist dark:border-white/20 bg-brand-navy/5 dark:bg-white/5 px-2.5 py-1 text-brand-navy dark:text-white/80">
                {openCount} open
              </span>
              {reviewCount > 0 ? (
                <span className="rounded-full border border-amber-400/40 bg-amber-500/15 px-2.5 py-1 text-amber-700 dark:text-amber-100">
                  {reviewCount} need review
                </span>
              ) : null}
            </div>
          ) : undefined
        }
      />

      {total === 0 ? (
        <div className="rounded-lg border p-8 space-y-4 text-center">
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-muted">
            <FolderKanban className="h-7 w-7 text-muted-foreground" />
          </div>
          <div className="space-y-2">
            <p className="text-base font-medium">No claims yet</p>
            <p className="text-sm text-muted-foreground max-w-md mx-auto">
              Claims appear here once a report enters the compliance lifecycle.
              Open a report and tap{" "}
              <span className="font-medium text-foreground">
                Start claim progress
              </span>{" "}
              to initialise tracking.
            </p>
          </div>
          <div className="flex flex-wrap justify-center gap-2 pt-1">
            <Link
              href="/dashboard/reports"
              className="px-3 py-1.5 text-sm rounded bg-foreground text-background"
            >
              Open reports →
            </Link>
            <Link
              href="/dashboard/inspections"
              className="px-3 py-1.5 text-sm rounded border"
            >
              Go to inspections
            </Link>
            <Link
              href="/dashboard/help"
              className="px-3 py-1.5 text-sm rounded border"
            >
              How does this work?
            </Link>
          </div>
        </div>
      ) : (
        <div className="space-y-6">
          {/* Minimal job status board */}
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-5">
            {board.map(({ state, label, cards, count }) => {
              return (
                <div
                  key={state}
                  className="rounded-lg border bg-muted/20 p-3 space-y-2 min-h-[8rem]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      {label}
                    </p>
                    <span className="text-[10px] text-muted-foreground">
                      {count}
                    </span>
                  </div>
                  <div className="space-y-1.5">
                    {cards.map((c) => (
                      <Link
                        key={c.id}
                        href={`/dashboard/claims/${c.reportId}`}
                        className="block rounded-md border bg-background px-2 py-1.5 text-xs hover:border-foreground/30"
                      >
                        <span className="font-medium line-clamp-1">
                          {c.report?.propertyAddress ??
                            c.report?.title ??
                            "Claim"}
                        </span>
                        <span className="block text-[10px] text-muted-foreground font-mono mt-0.5">
                          {c.currentState}
                        </span>
                      </Link>
                    ))}
                    {cards.length === 0 ? (
                      <p className="text-[11px] text-muted-foreground py-2">
                        No jobs here
                      </p>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>

        {moved ? (
          <p role="status" className="rounded-md border bg-muted/40 px-4 py-3 text-sm">
            Claims have changed since the last page you looked at, so one may have moved to a page
            you&apos;ve already seen.{" "}
            <Link href="/dashboard/claims" className="font-medium underline">
              Start again from the newest
            </Link>
          </p>
        ) : null}

        <div className="overflow-x-auto rounded-md border">
          <table className="min-w-full text-sm">
            <thead className="bg-muted/50">
              <tr>
                <th className="px-4 py-2 text-left">Address</th>
                <th className="px-4 py-2 text-left">Job</th>
                <th className="px-4 py-2 text-left">State</th>
                <th className="px-4 py-2 text-left">Updated</th>
                <th className="px-4 py-2 text-right">Open</th>
              </tr>
            </thead>
            <tbody>
              {claims.map((c) => (
                <tr key={c.id} className="border-t">
                  <td className="px-4 py-2">
                    <div className="font-medium">
                      {c.report?.propertyAddress ?? c.report?.title ?? "—"}
                    </div>
                    {c.managerReviewRequired ? (
                      <div className="text-xs text-warning-subtle-foreground mt-0.5">
                        Manager review required
                      </div>
                    ) : null}
                  </td>
                  <td className="px-4 py-2">{c.report?.hazardType ?? "—"}</td>
                  <td className="px-4 py-2">
                    <StateBadge state={c.currentState} closed={!!c.closedAt} />
                  </td>
                  <td className="px-4 py-2 text-muted-foreground">
                    <LocalDate at={c.updatedAt.toISOString()} />
                  </td>
                  <td className="px-4 py-2 text-right">
                    <Link
                      href={`/dashboard/claims/${c.reportId}`}
                      className="text-blue-600 hover:underline"
                    >
                      Open →
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {pageCount > 1 ? (
          <nav aria-label="Claims pages" className="flex items-center justify-between text-sm">
            {page > 1 ? (
              <Link href={pageLink(page - 1)} className="hover:underline">
                ← Newer
              </Link>
            ) : (
              <span />
            )}
            <span className="text-muted-foreground">
              Page {page} of {pageCount}
            </span>
            {page < pageCount ? (
              <Link href={pageLink(page + 1)} className="hover:underline">
                Older →
              </Link>
            ) : (
              <span />
            )}
          </nav>
        ) : null}
        </div>
      )}
    </SimpleDashboardPageFrame>
  );
}

function StateBadge({ state, closed }: { state: string; closed: boolean }) {
  const tone = closed
    ? "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
    : state.includes("DISPUTED")
      ? "bg-warning-subtle text-warning-subtle-foreground"
      : state.includes("HOLD")
        ? "bg-warning-subtle text-warning-subtle-foreground"
        : state.includes("INVOICE_PAID")
          ? "bg-success-subtle text-success-subtle-foreground"
          : "bg-info-subtle text-info-subtle-foreground";
  return (
    <span
      className={`inline-block rounded px-2 py-0.5 text-xs font-mono ${tone}`}
    >
      {state}
    </span>
  );
}
