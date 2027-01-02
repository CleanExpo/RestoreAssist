"use client";

import { useCallback, useEffect, useState } from "react";
import {
  DEFAULT_GST_TREATMENT,
  getGstTreatment,
  type GstTreatment,
} from "@/lib/gst-rules";
import { toLocalDateInputValue } from "@/lib/invoices/calc";
import { businessTimeZone, dayIn } from "@/lib/locale/zoned-day";

export function useOrganizationGst(): {
  treatment: GstTreatment;
  ready: boolean;
  /**
   * True when the tenant's treatment could not be resolved, so `treatment`
   * is still the AU default rather than the tenant's own rate (RA-7725).
   */
  failed: boolean;
  /** Today where the business is, or in this browser until that is known. */
  today: () => string;
} {
  const [treatment, setTreatment] = useState<GstTreatment>(DEFAULT_GST_TREATMENT);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [timezone, setTimezone] = useState<string>();

  useEffect(() => {
    fetch("/api/gst-treatment")
      .then((response) => (response.ok ? response.json() : null))
      .then((result) => {
        const country = result?.data?.country;
        if (country === "AU" || country === "NZ") {
          setTreatment(getGstTreatment(country));
          setTimezone(businessTimeZone({ country, timezone: result.data.timezone }));
        } else {
          setFailed(true);
        }
      })
      .catch(() => setFailed(true))
      .finally(() => setReady(true));
  }, []);

  const today = useCallback(
    () => (timezone ? dayIn(new Date(), timezone) : toLocalDateInputValue()),
    [timezone],
  );

  return { treatment, ready, failed, today };
}
