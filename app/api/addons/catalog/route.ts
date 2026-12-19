/**
 * GET /api/addons/catalog
 *
 * The in-app add-on packs catalog (Phase 5). Returns the recurring add-on
 * descriptors straight from the billing registry (the pricing SSOT — never
 * hardcoded here) plus the SKUs the caller's workspace already owns, so the
 * dashboard can render an "Active" badge vs. an "Add" button per pack.
 *
 * Read-only + auth-gated. No Stripe calls — purchasing goes through the
 * existing POST /api/addons/checkout.
 *
 * RA-8667 item 2: PUT { on: boolean } switches "Preview as customer" for
 * platform support staff. While it is on, their GET answers for a simulated
 * owner with no packs (lib/billing/addon-preview.ts). It writes one cookie and
 * nothing else.
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { RECURRING_ADDONS } from "@/lib/billing/addon-registry";
import { getEntitlementWorkspaceForUser } from "@/lib/entitlements";
import { apiError, fromException } from "@/lib/api-errors";
import { validateCsrf } from "@/lib/csrf";
import { isProductionBuild } from "@/lib/env";
import { addonPreviewState, previewAccess } from "@/lib/billing/addon-preview";
import {
  ADDON_PREVIEW_COOKIE,
  ADDON_PREVIEW_MAX_AGE_SECONDS,
} from "@/lib/billing/addon-preview-guard";
import { technicianSeatUsage } from "@/lib/billing/technician-seats";
import { getOrganizationOwner } from "@/lib/organization-credits";
import { addonCheckoutHasWorkspace } from "@/lib/billing/addon-checkout-workspace";
import { canOpenDashboardPage } from "@/lib/auth/dashboard-page-access";
import {
  addonAccess,
  addonFeatureLive,
  holdingFor,
  LICENCE_ADDON_ENDED_REASON,
  LICENCE_ADDON_REASON,
  type AddonAccess,
  type AddonHolding,
  type AddonHoldingRow,
} from "@/lib/billing/addon-access";
import { workspaceHasTrialFullPlan } from "@/lib/billing/trial-full-plan";
import {
  getLicenceStatus,
  isLicenceEnforcedNow,
  licenceAddonAccess,
  licenceNow,
} from "@/lib/licence/licence";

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

    // Public catalog fields only — sourced from each add-on's own SSOT via the
    // registry, so price/name/description can never drift from checkout.
    const addons = Object.values(RECURRING_ADDONS).map((a) => ({
      sku: a.sku,
      name: a.name,
      description: a.description,
      amount: a.amount,
      currency: a.currency,
      interval: a.interval,
      perSeat: a.perSeat ?? false,
    }));

    // RA-8667 item 2: answered before any entitlement is read, so a preview
    // reply holds nothing of the operator's own business.
    const preview = await addonPreviewState(req, session);
    if (preview.on) {
      const access: Record<string, AddonAccess> = {};
      for (const a of addons) access[a.sku] = previewAccess(a);
      return NextResponse.json({
        addons,
        owned: [],
        technicianSeats: { purchased: 0, free: 0, used: 0, unlimited: false },
        access,
        previewSwitch: { on: true },
      });
    }

    // Which of these the caller's business already has an ACTIVE entitlement
    // for. RA-7893: an invited technician reads the owner's workspace.
    let owned: string[] = [];
    const rows = new Map<string, AddonHoldingRow>();
    // Self-hosted copy (founder ruling 17/12/2026): ownership comes from the
    // signed licence, the same source the add-on gate (requireAddonForWorkspace)
    // reads there, so a card never says on what the gate refuses. Entitlement
    // rows and the trial are not read: on a client's own server they are
    // editable by the client.
    const licenceEnforced = isLicenceEnforcedNow();
    const licenceStatus = licenceEnforced ? getLicenceStatus() : null;
    const licenceOwns = (sku: string) =>
      licenceStatus !== null &&
      licenceAddonAccess(licenceStatus, sku, licenceNow()) === "active";
    const workspace = licenceEnforced
      ? null
      : await getEntitlementWorkspaceForUser(session.user.id);
    // Trial full plan: the same check, on the same workspace, the add-on gate
    // (requireAddonForWorkspace) makes, so a card never says on what the gate
    // refuses, or off what it allows.
    const trialFullPlan = workspace
      ? await workspaceHasTrialFullPlan(workspace.id)
      : false;
    if (workspace) {
      const skus = addons.map((a) => a.sku);
      const entitlements = await prisma.featureEntitlement.findMany({
        where: { workspaceId: workspace.id, active: true, sku: { in: skus } },
        select: { sku: true, stripePriceId: true, stripeSubscriptionId: true },
        take: 100,
      });
      for (const e of entitlements) rows.set(e.sku, e);
      // The trial adds every pack that works today; a switched-off one is not
      // drawn as owned unless the business holds a row for it.
      owned = trialFullPlan
        ? skus.filter((sku) => rows.has(sku) || addonFeatureLive(sku))
        : entitlements.map((e) => e.sku);
    }
    if (licenceEnforced) {
      owned = addons.map((a) => a.sku).filter(licenceOwns);
    }
    const holding = (sku: string): AddonHolding => {
      if (licenceEnforced) return licenceOwns(sku) ? "included" : "none";
      const row = rows.get(sku);
      if (row) return holdingFor(row);
      return trialFullPlan ? "trial" : "none";
    };

    // J-09: seats in use vs purchased, so the seat card can say how many are
    // left and offer another seat once the pack is active.
    const caller = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: {
        organizationId: true,
        role: true,
        subscriptionStatus: true,
        trialEndsAt: true,
      },
    });
    const technicianSeats = caller?.organizationId
      ? await technicianSeatUsage(prisma, caller.organizationId)
      : null;

    // RA-8466: the label and the one action each card may offer, decided by
    // the same rules checkout applies (lib/billing/addon-access.ts).
    const ownerId = await getOrganizationOwner(session.user.id);
    const viewer = {
      isBillingOwner: ownerId === null || ownerId === session.user.id,
      inOrganisation: ownerId !== null,
      role: caller?.role ?? null,
      subscriptionStatus: caller?.subscriptionStatus ?? null,
      trialEndsAt: caller?.trialEndsAt ?? null,
      // RA-8665: the function checkout itself calls before it creates a
      // Stripe customer, asked once for a pack and once for a seat.
      hasWorkspace: {
        pack: await addonCheckoutHasWorkspace(session.user.id, false),
        seat: await addonCheckoutHasWorkspace(session.user.id, true),
      },
      // RA-8665: the same rule, and the same session role, the billing pages'
      // own guard (requireDashboardPageAccess) uses.
      canOpenBillingPages: canOpenDashboardPage(
        (session.user as { role?: string }).role,
        "/dashboard/subscription",
      ),
    };
    const access: Record<string, AddonAccess> = {};
    for (const a of addons) {
      // A client's own server: add-ons come with the licence, never from this
      // page's checkout, and one that has ended says so.
      if (licenceStatus && !licenceOwns(a.sku)) {
        const ended =
          licenceAddonAccess(licenceStatus, a.sku, licenceNow()) === "read_only";
        access[a.sku] = {
          label: "optional_paid",
          holding: "none",
          action: "none",
          reason: ended ? LICENCE_ADDON_ENDED_REASON : LICENCE_ADDON_REASON,
        };
        continue;
      }
      access[a.sku] = addonAccess({
        perSeat: a.perSeat,
        holding: holding(a.sku),
        viewer,
        featureLive: addonFeatureLive(a.sku),
      });
    }

    // RA-8665: the verdicts are the reply's only answer about billing. The
    // deck reads the line above the cards from them (introAudience); there is
    // no separate audience or canManageBilling field to disagree with them.
    return NextResponse.json({
      addons,
      owned,
      technicianSeats,
      access,
      // Only platform support staff get this field, so only they can be shown
      // the switch.
      ...(preview.available ? { previewSwitch: { on: false } } : {}),
    });
  } catch (error) {
    return fromException(req, error, { stage: "catalog" });
  }
}

export async function PUT(req: NextRequest) {
  const csrf = validateCsrf(req);
  if (csrf) return csrf;
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(req, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    const body = (await req.json().catch(() => null)) as { on?: unknown } | null;
    if (typeof body?.on !== "boolean") {
      return apiError(req, {
        code: "VALIDATION",
        message: "`on` must be true or false",
        status: 400,
      });
    }
    // Platform support staff only, in either direction. An account that loses
    // the role while the preview is on waits for the cookie to end (two hours).
    if (!(await addonPreviewState(req, session)).available) {
      return apiError(req, { code: "FORBIDDEN", message: "Forbidden", status: 403 });
    }
    const res = NextResponse.json({ previewSwitch: { on: body.on } });
    res.cookies.set(ADDON_PREVIEW_COOKIE, body.on ? session.user.id : "", {
      httpOnly: true,
      sameSite: "lax",
      secure: isProductionBuild(),
      path: "/",
      maxAge: body.on ? ADDON_PREVIEW_MAX_AGE_SECONDS : 0,
    });
    return res;
  } catch (error) {
    return fromException(req, error, { stage: "preview-switch" });
  }
}
