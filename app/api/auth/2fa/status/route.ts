/**
 * RA-8776 - GET /api/auth/2fa/status
 *
 * What /dashboard/security needs to pick its panel: is two-factor on, does the
 * account have a password (so which proof to ask for), and how many recovery
 * codes are left. No key, hash or code leaves the server.
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { parseRecoveryCodes } from "@/lib/auth/two-factor";
import { hasPasswordOnFile } from "@/lib/auth/two-factor-no-password";
import { apiError, fromException } from "@/lib/api-errors";

export async function GET(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(req, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: {
        password: true,
        twoFactorEnabled: true,
        twoFactorRecoveryCodes: true,
      },
    });
    if (!user) {
      return apiError(req, {
        code: "NOT_FOUND",
        message: "User not found",
        status: 404,
      });
    }

    return NextResponse.json(
      {
        enabled: user.twoFactorEnabled,
        hasPassword: hasPasswordOnFile(user.password),
        recoveryCodesLeft: parseRecoveryCodes(user.twoFactorRecoveryCodes)
          .length,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    return fromException(req, err, { stage: "2fa-status" });
  }
}
