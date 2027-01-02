"use client";

import { useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import {
  ANOTHER_CUSTOMER,
  carriedOver,
  goesElsewhere,
  withoutFormer,
  type CustomerFields,
} from "@/lib/invoices/former-customer";

/**
 * Keeps one customer's details off another one's invoice. When the email on an
 * invoice form changes, the phone, address, ABN and client link on it may be
 * someone else's, and only the person knows, so they are asked.
 */
export function useSameCustomer({
  now,
  linked,
  takeOff,
}: {
  now: CustomerFields;
  /** The invoice is linked to a saved client. */
  linked: boolean;
  /** Puts what is left on the form, and takes the client link off. */
  takeOff: (left: CustomerFields) => void;
}) {
  // Whoever the details on the form are for. Nobody until they are complete.
  const former = useRef<CustomerFields | null>(null);
  const [asking, setAsking] = useState(false);

  const belongsTo = (customer: CustomerFields | null) => {
    former.current = customer;
    setAsking(false);
  };

  // A detail changed while the email stays is this same customer's.
  const { phone, address, abn } = now;
  useEffect(() => {
    const last = former.current;
    if (last && !goesElsewhere(last, now)) former.current = { ...last, phone, address, abn };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when a detail changes
  }, [phone, address, abn]);

  /** True when the person has to answer before the invoice can be saved. */
  const check = (): boolean => {
    if (!now.name.trim() || !now.email.trim()) return false;
    const last = former.current;
    const ask =
      last !== null &&
      goesElsewhere(last, now) &&
      (linked || carriedOver(last, now).length > 0);
    setAsking(ask);
    if (!ask && (last === null || goesElsewhere(last, now))) former.current = now;
    return ask;
  };

  return {
    belongsTo,
    check,
    question:
      asking && former.current
        ? {
            email: now.email.trim(),
            carried: carriedOver(former.current, now),
            linked,
            onSame: () => belongsTo(now),
            onAnother: () => {
              const left = former.current ? withoutFormer(former.current, now) : now;
              belongsTo(null);
              takeOff(left);
              toast(ANOTHER_CUSTOMER);
            },
          }
        : null,
  };
}
