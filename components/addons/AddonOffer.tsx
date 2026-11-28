"use client";

/**
 * RA-8667 (founder order in RA-8665): offer each pack at the moment it is
 * useful, on the screen where the need arises: Payments Collection on an
 * invoice, a technician seat on the Team page, Floor Plan Underlay in the
 * floor plan panel.
 *
 * This file decides nothing about billing. It draws one pack with the shared
 * card deck, so the control, price, terms and checkout are the deck's own,
 * and the control comes from the server's verdict (addonAccess, through
 * GET /api/addons/catalog). offerInContext, read from that same verdict,
 * decides whether the pack is drawn here at all. With no verdict, nothing is
 * drawn.
 *
 * It is a purchase surface, so it sits inside BillingGate and shows nothing,
 * and loads nothing, in the iOS app (App Review 3.1.1).
 */

import BillingGate from "@/components/capacitor/BillingGate";
import { AddonCardDeck } from "./AddonCardDeck";

export interface AddonOfferProps {
  /** The pack to offer, by its registry SKU. */
  sku: string;
  className?: string;
}

export function AddonOffer({ sku, className }: AddonOfferProps) {
  return (
    <BillingGate fallback={null}>
      <AddonCardDeck
        only={[sku]}
        inContext
        returnTo="addons"
        className={className}
      />
    </BillingGate>
  );
}
