/**
 * POST /api/self-host/beacon: a client's own copy reports its version and
 * health. Sender: lib/self-host/beacon.ts.
 *
 * Public by design: the copy has no account here, so the signed licence is the
 * authority. An ended licence still reports. Refuses everything while
 * LICENCE_PUBLIC_KEY_PEM is empty. The licence text is never stored or logged.
 */
import { NextRequest, NextResponse } from "next/server";
import { apiError, fromException } from "@/lib/api-errors";
import {
  isLicenceEnforcedNow,
  LICENCE_PUBLIC_KEY_PEM,
  verifiedLicence,
} from "@/lib/licence/licence";
import { readBoundedBody } from "@/lib/media/bounded-body";
import { prisma } from "@/lib/prisma";
import { applyRateLimit } from "@/lib/rate-limiter";
import {
  BEACON_MAX_BYTES,
  beaconReportSchema,
} from "@/lib/self-host/beacon-report";

export const dynamic = "force-dynamic";

const RATE_WINDOW_MS = 15 * 60 * 1000;

function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
}

export async function POST(request: NextRequest) {
  // Client copies report to RestoreAssist, never to each other.
  if (isLicenceEnforcedNow()) {
    return apiError(request, {
      code: "NOT_FOUND",
      message: "Not found",
      status: 404,
    });
  }

  try {
    const byAddress = await applyRateLimit(request, {
      maxRequests: 30,
      windowMs: RATE_WINDOW_MS,
      prefix: "self-host-beacon-ip",
      failClosedOnUpstashError: true,
    });
    if (byAddress) return byAddress;

    const bytes = await readBoundedBody(request, BEACON_MAX_BYTES);
    if (!bytes) {
      return apiError(request, {
        code: "VALIDATION",
        message: "The report is too large.",
        status: 413,
      });
    }
    const report = beaconReportSchema.safeParse(parseJson(bytes));
    if (!report.success) {
      return apiError(request, {
        code: "VALIDATION",
        message: "The report is not in the expected format.",
        status: 400,
      });
    }

    const licence = verifiedLicence(
      report.data.licence,
      LICENCE_PUBLIC_KEY_PEM || null,
    );
    if (!licence) {
      return apiError(request, {
        code: "FORBIDDEN",
        message: "The licence could not be verified.",
        status: 403,
      });
    }
    const { licenceId } = licence;
    const byLicence = await applyRateLimit(request, {
      maxRequests: 10,
      windowMs: RATE_WINDOW_MS,
      prefix: "self-host-beacon-licence",
      key: licenceId,
      failClosedOnUpstashError: true,
    });
    if (byLicence) return byLicence;

    const { version, healthy } = report.data;
    const row = { version, healthy, lastSeenAt: new Date() };
    await prisma.selfHostedCopy.upsert({
      where: { licenceId },
      create: { licenceId, ...row },
      update: row,
      select: { licenceId: true },
    });
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    return fromException(request, error, { stage: "self-host-beacon" });
  }
}
