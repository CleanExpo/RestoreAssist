import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import {
  verifyAdminFromDb,
  verifyPlatformSupportOperator,
} from "@/lib/admin-auth";
import { apiError } from "@/lib/api-errors";

const CRON_JOBS = [
  {
    id: "advance-workflows",
    name: "Advance Workflows",
    description: "Progresses inspection workflows to next stage",
    path: "/api/cron/advance-workflows",
  },
  {
    id: "cleanup",
    name: "Cleanup",
    description: "Removes stale/orphaned data",
    path: "/api/cron/cleanup",
  },
  {
    id: "cleanup-expired-files",
    name: "Cleanup Expired Files",
    description: "Deletes expired upload files",
    path: "/api/cron/cleanup-expired-files",
  },
  {
    id: "dead-letter-review",
    name: "Dead Letter Review",
    description: "Reviews and requeues failed jobs",
    path: "/api/cron/dead-letter-review",
  },
  {
    id: "process-emails",
    name: "Process Emails",
    description: "Sends queued email notifications",
    path: "/api/cron/process-emails",
  },
  {
    id: "sync-invoices",
    name: "Sync Invoices",
    description: "Syncs invoices with accounting integrations",
    path: "/api/cron/sync-invoices",
  },
  {
    id: "override-governance",
    name: "Override Governance",
    description:
      "Monthly M-15 roll-up of SOFT-gap override rates (5% safeguard)",
    path: "/api/cron/override-governance",
  },
];

const CRON_TRIGGER_FAILURE_ERROR = "Cron job trigger failed";

// GET — list all cron jobs
export async function GET(_request: NextRequest) {
  const session = await getServerSession(authOptions);
  const auth = await verifyAdminFromDb(session);
  if (auth.response) return auth.response;
  // RA-8043c: the platform job list is staff data, gated like POST below.
  const operator = await verifyPlatformSupportOperator(auth);
  if (operator.response) return operator.response;
  return NextResponse.json({ jobs: CRON_JOBS });
}

// POST — manually trigger a cron job
export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);
  const auth = await verifyAdminFromDb(session);
  if (auth.response) return auth.response;
  // RA-7647: every self-signup is ADMIN; firing platform jobs is staff work.
  const operator = await verifyPlatformSupportOperator(auth);
  if (operator.response) return operator.response;
  const { jobId } = await request.json();
  const job = CRON_JOBS.find((j) => j.id === jobId);
  if (!job)
    return apiError(request, {
      code: "NOT_FOUND",
      message: "Job not found",
      status: 404,
    });

  try {
    const res = await fetch(`${process.env.NEXTAUTH_URL}${job.path}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${process.env.CRON_SECRET ?? ""}` },
    });
    return NextResponse.json({ success: res.ok, status: res.status });
  } catch (err) {
    console.error("[admin/cron-jobs POST] Cron trigger failed:", err);
    return NextResponse.json(
      { success: false, error: CRON_TRIGGER_FAILURE_ERROR },
      { status: 500 },
    );
  }
}
