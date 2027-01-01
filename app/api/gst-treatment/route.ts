import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { apiError, fromException } from "@/lib/api-errors";
import { resolveUserGstTreatment } from "@/lib/gst/resolve-user-gst";
import { billingTimeZone } from "@/lib/invoices/billing-day";

/** Read-only tenant tax treatment for every authenticated organisation member. */
export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(undefined, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    // Each field is named: everyone who signs in gets this, and no amount may
    // come with it.
    const { country, rate, ratePercent, currency, percentLabel, xeroTaxType, myobTaxCode, qboTaxRateName } =
      await resolveUserGstTreatment(session.user.id);
    const timezone = await billingTimeZone(session.user.id);
    return NextResponse.json({
      data: { country, rate, ratePercent, currency, percentLabel, xeroTaxType, myobTaxCode, qboTaxRateName, timezone },
    });
  } catch (error) {
    return fromException(undefined, error, { stage: "gst-treatment:get" });
  }
}
