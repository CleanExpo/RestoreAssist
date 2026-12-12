import { cookies, headers } from "next/headers";

import {
  FIRST_TOUCH_COOKIE,
  attributionForRequest,
} from "@/lib/analytics/attribution";
import { recordPublicFunnelEvent } from "@/lib/analytics/record-signup-funnel";
import {
  clientIpFromHeaders,
  takeSignupViewSlot,
} from "@/lib/analytics/signup-view-limit";
import SignupForm from "./SignupForm";

export const dynamic = "force-dynamic";

/** A slow or missing table must not hold the first HTML. */
const VIEW_WRITE_BUDGET_MS = 400;

/**
 * The form is a client component, but this page is the first HTML. The view
 * is recorded here so it does not depend on a script. A flood is not recorded:
 * the cap is checked before any database call.
 */
export default async function SignupPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const raw = (await searchParams) ?? {};
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") params.set(key, value);
  }
  const headerList = await headers();
  const host = headerList.get("x-forwarded-host") ?? headerList.get("host") ?? "restoreassist.app";
  if (takeSignupViewSlot(clientIpFromHeaders(headerList))) {
    await Promise.race([
      recordPublicFunnelEvent({
        eventName: "signup_viewed",
        attribution: attributionForRequest({
          cookie: (await cookies()).get(FIRST_TOUCH_COOKIE)?.value,
          searchParams: params,
          referrer: headerList.get("referer"),
          siteHost: host.split(":")[0] ?? host,
          landing: "/signup",
        }),
      }),
      new Promise<void>((resolve) => {
        setTimeout(resolve, VIEW_WRITE_BUDGET_MS);
      }),
    ]);
  }
  return <SignupForm />;
}
