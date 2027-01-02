import { describe, it, expect } from "vitest";
import {
  addonControl,
  offerInContext,
  addonAccess,
  billingAudience,
  billingStanding,
  mayManageBilling,
  addonFeatureLive,
  holdingFor,
  COMING_SOON_REASON,
  NO_BUSINESS_REASON,
  NO_PLAN_REASON,
  NO_WORKSPACE_REASON,
  OWNER_ONLY_REASON,
  TRIAL_PACK_REASON,
  type AddonViewer,
} from "../addon-access";
import { COMPLIMENTARY_PRICE_ID } from "../founding-trial-grant";

const NOW = Date.UTC(2026, 10, 19);
const IN_TEN_DAYS = new Date(NOW + 10 * 24 * 60 * 60 * 1000);
const TEN_DAYS_AGO = new Date(NOW - 10 * 24 * 60 * 60 * 1000);

const owner = (over: Partial<AddonViewer> = {}): AddonViewer => ({
  isBillingOwner: true,
  inOrganisation: true,
  role: "ADMIN",
  subscriptionStatus: "ACTIVE",
  trialEndsAt: null,
  hasWorkspace: { pack: true, seat: true },
  canOpenBillingPages: true,
  ...over,
});

describe("holdingFor", () => {
  it("reads the entitlement row, not pricing copy", () => {
    expect(holdingFor(null)).toBe("none");
    expect(
      holdingFor({ stripePriceId: COMPLIMENTARY_PRICE_ID, stripeSubscriptionId: null }),
    ).toBe("complimentary");
    expect(holdingFor({ stripePriceId: "price_1", stripeSubscriptionId: "sub_1" })).toBe(
      "paid",
    );
    // A grandfathered row: active, no subscription, no complimentary marker.
    expect(holdingFor({ stripePriceId: null, stripeSubscriptionId: null })).toBe(
      "included",
    );
  });
});

describe("addonAccess mirrors POST /api/addons/checkout", () => {
  const cases: Array<{
    name: string;
    perSeat: boolean;
    holding: "none" | "complimentary" | "paid" | "included";
    viewer: AddonViewer;
    featureLive?: boolean;
    label: string;
    action: string;
  }> = [
    {
      name: "active-plan owner can buy a flat pack",
      perSeat: false,
      holding: "none",
      viewer: owner(),
      label: "optional_paid",
      action: "buy",
    },
    {
      name: "current-trial owner cannot buy a flat pack (checkout 403 upgradeRequired)",
      perSeat: false,
      holding: "none",
      viewer: owner({ subscriptionStatus: "TRIAL", trialEndsAt: IN_TEN_DAYS }),
      label: "unavailable",
      action: "choose_plan",
    },
    {
      name: "current-trial owner can buy a technician seat",
      perSeat: true,
      holding: "none",
      viewer: owner({ subscriptionStatus: "TRIAL", trialEndsAt: IN_TEN_DAYS }),
      label: "optional_paid",
      action: "buy",
    },
    {
      name: "expired trial cannot buy even a seat",
      perSeat: true,
      holding: "none",
      viewer: owner({ subscriptionStatus: "TRIAL", trialEndsAt: TEN_DAYS_AGO }),
      label: "unavailable",
      action: "choose_plan",
    },
    {
      // RA-8469: a user row with no plan at all, not just a non-ACTIVE one.
      name: "an owner with no subscription status (null) must choose a plan",
      perSeat: false,
      holding: "none",
      viewer: owner({ subscriptionStatus: null }),
      label: "unavailable",
      action: "choose_plan",
    },
    {
      name: "lifetime status is not ACTIVE, so checkout refuses",
      perSeat: false,
      holding: "none",
      viewer: owner({ subscriptionStatus: "LIFETIME" }),
      label: "unavailable",
      action: "choose_plan",
    },
    {
      name: "a solo operator who is not ADMIN cannot buy a seat",
      perSeat: true,
      holding: "none",
      viewer: owner({ role: "USER" }),
      label: "optional_paid",
      action: "ask_owner",
    },
    {
      name: "team member is sent to the owner",
      perSeat: false,
      holding: "none",
      viewer: owner({ isBillingOwner: false, role: "MANAGER" }),
      label: "optional_paid",
      action: "ask_owner",
    },
    {
      name: "team member on a paid pack still cannot manage it",
      perSeat: false,
      holding: "paid",
      viewer: owner({ isBillingOwner: false, role: "USER" }),
      label: "optional_paid",
      action: "ask_owner",
    },
    {
      name: "owner of a paid flat pack manages it",
      perSeat: false,
      holding: "paid",
      viewer: owner(),
      label: "optional_paid",
      action: "manage",
    },
    {
      name: "owner of a paid seat pack adds a seat",
      perSeat: true,
      holding: "paid",
      viewer: owner(),
      label: "optional_paid",
      action: "add_seat",
    },
    {
      // Checkout refuses any purchase while the base plan is not ACTIVE, even
      // one more seat on an existing pack, so the card must not offer it.
      name: "owner of a paid seat pack on a past-due plan manages it, no Add a seat",
      perSeat: true,
      holding: "paid",
      viewer: owner({ subscriptionStatus: "PAST_DUE" }),
      label: "optional_paid",
      action: "manage",
    },
    {
      name: "complimentary pack has no button, even for the owner",
      perSeat: false,
      holding: "complimentary",
      viewer: owner(),
      label: "complimentary_pilot",
      action: "none",
    },
    {
      name: "complimentary seats are not sold either",
      perSeat: true,
      holding: "complimentary",
      viewer: owner({ subscriptionStatus: "TRIAL", trialEndsAt: IN_TEN_DAYS }),
      label: "complimentary_pilot",
      action: "none",
    },
    {
      name: "grandfathered pack is included",
      perSeat: false,
      holding: "included",
      viewer: owner({ isBillingOwner: false }),
      label: "included",
      action: "none",
    },
    {
      name: "a pack whose feature is off is coming soon, not for sale",
      perSeat: false,
      holding: "none",
      viewer: owner(),
      featureLive: false,
      label: "unavailable",
      action: "none",
    },
  ];

  for (const c of cases) {
    it(c.name, () => {
      const got = addonAccess({
        perSeat: c.perSeat,
        holding: c.holding,
        viewer: c.viewer,
        featureLive: c.featureLive,
        now: NOW,
      });
      expect(got.label).toBe(c.label);
      expect(got.action).toBe(c.action);
      expect(got.reason.length).toBeGreaterThan(0);
    });
  }

  it("RA-8469: a null subscription status gives the no-plan reason", () => {
    const got = addonAccess({
      perSeat: false,
      holding: "none",
      viewer: owner({ subscriptionStatus: null }),
      now: NOW,
    });
    expect(got).toMatchObject({ action: "choose_plan", reason: NO_PLAN_REASON });
  });

  it("says why in plain words", () => {
    expect(
      addonAccess({
        perSeat: false,
        holding: "none",
        viewer: owner({ subscriptionStatus: "TRIAL", trialEndsAt: IN_TEN_DAYS }),
        now: NOW,
      }).reason,
    ).toBe(TRIAL_PACK_REASON);
    expect(
      addonAccess({
        perSeat: false,
        holding: "none",
        viewer: owner({ isBillingOwner: false }),
        now: NOW,
      }).reason,
    ).toBe(OWNER_ONLY_REASON);
    expect(
      addonAccess({
        perSeat: false,
        holding: "none",
        viewer: owner(),
        featureLive: false,
        now: NOW,
      }).reason,
    ).toBe(COMING_SOON_REASON);
  });
});

describe("RA-8665: a pack needs the workspace checkout files it on", () => {
  it("RA-8665: an account with no business workspace is offered no buy on a pack, and is told why", () => {
    const got = addonAccess({
      perSeat: false,
      holding: "none",
      viewer: owner({ role: "USER", hasWorkspace: { pack: false, seat: true } }),
      now: NOW,
    });
    expect(got).toMatchObject({
      label: "unavailable",
      action: "none",
      reason: NO_WORKSPACE_REASON,
    });
  });

  it("a seat reads the seat answer, not the pack answer", () => {
    expect(
      addonAccess({
        perSeat: true,
        holding: "none",
        viewer: owner({ hasWorkspace: { pack: false, seat: true } }),
        now: NOW,
      }).action,
    ).toBe("buy");
  });

  it("RA-8665: an owner whose seat checkout would find no workspace (only one SUSPENDED) is offered no seat Add", () => {
    expect(
      addonAccess({
        perSeat: true,
        holding: "none",
        viewer: owner({ hasWorkspace: { pack: true, seat: false } }),
        now: NOW,
      }),
    ).toMatchObject({ label: "unavailable", action: "none", reason: NO_WORKSPACE_REASON });
  });
});

describe("RA-8665: an account in no business is not sent to a business owner", () => {
  it("RA-8665: billingStanding names owner, staff and no_business from one rule", () => {
    expect(billingStanding(owner())).toBe("owner");
    expect(billingStanding(owner({ isBillingOwner: false, role: "USER", canOpenBillingPages: false }))).toBe("staff");
    // No organisation, so it counts as its own billing owner, but the billing
    // pages refuse role USER: it may not act, and it has no owner to ask.
    expect(
      billingStanding(owner({ inOrganisation: false, role: "USER", canOpenBillingPages: false })),
    ).toBe("no_business");
  });

  it("RA-8665: the intro audience is read from the card verdicts, never from the viewer", () => {
    const card = (action: string) =>
      ({ label: "optional_paid", holding: "none", action, reason: "r" }) as never;
    for (const action of ["buy", "add_seat", "manage", "choose_plan"]) {
      expect(billingAudience({ A: card("none"), B: card(action) })).toBe("owner");
    }
    expect(billingAudience({ A: card("ask_owner"), B: card("none") })).toBe("staff");
    expect(billingAudience({ A: card("ask_owner"), B: card("buy") })).toBe("owner");
    // No card offers anything: no intro. An action this rule does not know
    // offers nothing either.
    expect(billingAudience({ A: card("none"), B: card("none") })).toBeNull();
    expect(billingAudience({})).toBeNull();
    expect(billingAudience({ A: card("teleport") })).toBeNull();
  });

  it("RA-8665: a stale ADMIN session in no business and with no workspace gets no intro", () => {
    // Round 7: the session says ADMIN (so the billing pages open), the
    // database says USER, there is no organisation and no workspace. Every
    // card offers nothing, so the intro must offer nothing either.
    const viewer = owner({
      inOrganisation: false,
      role: "USER",
      canOpenBillingPages: true,
      hasWorkspace: { pack: false, seat: false },
    });
    const access: Record<string, ReturnType<typeof addonAccess>> = {};
    for (const [sku, perSeat] of [["PACK", false], ["SEAT", true]] as const) {
      access[sku] = addonAccess({ perSeat, holding: "none", viewer, now: NOW });
      expect(access[sku].action).toBe("none");
    }
    expect(billingAudience(access)).toBeNull();
  });

  it("RA-8665: every pack tells an account in no business that it is not part of one, and offers no control", () => {
    const viewer = owner({ inOrganisation: false, role: "USER", canOpenBillingPages: false });
    for (const perSeat of [false, true]) {
      for (const holding of ["none", "paid"] as const) {
        expect(addonAccess({ perSeat, holding, viewer, now: NOW })).toMatchObject({
          action: "none",
          reason: NO_BUSINESS_REASON,
        });
      }
    }
  });

  it("RA-8665: a seat refused for the database role names no owner when there is no business", () => {
    // Session role ADMIN (billing pages open) but database role USER.
    const got = addonAccess({
      perSeat: true,
      holding: "none",
      viewer: owner({ inOrganisation: false, role: "USER" }),
      now: NOW,
    });
    expect(got).toMatchObject({ action: "none", reason: NO_BUSINESS_REASON });
  });

  it("offers no seat to an owner with no business, where checkout could not count technicians", () => {
    const seat = (holding: "paid" | "none") =>
      addonAccess({ perSeat: true, holding, viewer: owner({ inOrganisation: false }), now: NOW });
    expect(seat("none")).toMatchObject({ action: "none", reason: NO_BUSINESS_REASON });
    // Seats already paid for can still be cancelled.
    expect(seat("paid").action).toBe("manage");
  });
});

describe("RA-8665: a card never sends anyone to a billing page that turns them away", () => {
  it("RA-8665: a viewer the billing pages refuse is offered no buy, plan or manage control on any pack", () => {
    const viewer = owner({ role: "USER", canOpenBillingPages: false });
    for (const perSeat of [false, true]) {
      for (const subscriptionStatus of ["ACTIVE", "TRIAL", null]) {
        for (const holding of ["none", "paid"] as const) {
          const got = addonAccess({
            perSeat,
            holding,
            viewer: { ...viewer, subscriptionStatus, trialEndsAt: IN_TEN_DAYS },
            now: NOW,
          });
          expect(got).toMatchObject({ action: "ask_owner", reason: OWNER_ONLY_REASON });
        }
      }
    }
  });

  it("RA-8665: one rule, mayManageBilling, decides both the owner offer and every billing control", () => {
    expect(mayManageBilling(owner())).toBe(true);
    expect(mayManageBilling(owner({ canOpenBillingPages: false }))).toBe(false);
    expect(mayManageBilling(owner({ isBillingOwner: false }))).toBe(false);
    // The offer and the controls cannot disagree: whenever the rule says no,
    // every pack asks the owner; whenever a pack offers any control other
    // than asking the owner, the rule says yes.
    for (const isBillingOwner of [true, false]) {
      for (const canOpenBillingPages of [true, false]) {
        for (const role of ["ADMIN", "MANAGER", "USER"]) {
          const viewer = owner({ isBillingOwner, canOpenBillingPages, role });
          for (const perSeat of [false, true]) {
            const got = addonAccess({ perSeat, holding: "none", viewer, now: NOW });
            if (!mayManageBilling(viewer)) {
              expect(got).toMatchObject({ action: "ask_owner", reason: OWNER_ONLY_REASON });
            }
            if (got.action !== "ask_owner") expect(mayManageBilling(viewer)).toBe(true);
          }
        }
      }
    }
  });
});

describe("addonFeatureLive", () => {
  // RA-8845: the save route refuses every fetched listing plan, so the pack
  // stays off with the switch on until that save path is built.
  it("Floor Plan Underlay stays off with the listing-import switch on, while a fetched plan cannot be saved", () => {
    const saved = process.env.NEXT_PUBLIC_UNDERLAY_URL_IMPORT;
    delete process.env.NEXT_PUBLIC_UNDERLAY_URL_IMPORT;
    try {
      expect(addonFeatureLive("FLOORPLAN_UNDERLAY")).toBe(false);
      for (const on of ["1", "true", "on"]) {
        process.env.NEXT_PUBLIC_UNDERLAY_URL_IMPORT = on;
        expect(addonFeatureLive("FLOORPLAN_UNDERLAY")).toBe(false);
      }
    } finally {
      if (saved === undefined) delete process.env.NEXT_PUBLIC_UNDERLAY_URL_IMPORT;
      else process.env.NEXT_PUBLIC_UNDERLAY_URL_IMPORT = saved;
    }
  });

  it("every other pack is live", () => {
    expect(addonFeatureLive("VOICE")).toBe(true);
    expect(addonFeatureLive("TECHNICIAN_SEATS")).toBe(true);
  });
});

describe("RA-8667: offerInContext reads only the judge's verdict", () => {
  const staff = owner({ isBillingOwner: false, role: "USER", canOpenBillingPages: false });
  const verdict = (
    perSeat: boolean,
    holding: "none" | "complimentary" | "paid" | "included",
    viewer: AddonViewer,
    over: { featureLive?: boolean } = {},
  ) => addonAccess({ perSeat, holding, viewer, now: NOW, ...over });

  it.each([
    ["owner, pack not held, active plan: buy", verdict(false, "none", owner()), true],
    ["owner, no plan: choose a plan", verdict(false, "none", owner({ subscriptionStatus: null })), true],
    ["staff, pack not held: who to ask", verdict(false, "none", staff), true],
    ["owner, seat pack held: add a seat", verdict(true, "paid", owner()), true],
    ["owner, pack held and paid: manage", verdict(false, "paid", owner()), false],
    ["staff, pack held: nothing to ask for", verdict(false, "paid", staff), false],
    ["pack included", verdict(false, "included", owner()), false],
    ["pack free in the Founding Trial", verdict(false, "complimentary", owner()), false],
    ["feature switched off", verdict(false, "none", owner(), { featureLive: false }), false],
    ["no workspace", verdict(false, "none", owner({ hasWorkspace: { pack: false, seat: false } })), false],
    ["account in no business", verdict(false, "none", owner({ inOrganisation: false, role: "USER", canOpenBillingPages: false })), false],
  ])("%s", (_name, access, shown) => {
    expect(offerInContext(access)).toBe(shown);
  });

  it("a card with no verdict is never offered, whatever its action says", () => {
    expect(offerInContext({ label: "unknown", holding: "none", action: "buy" })).toBe(false);
    expect(offerInContext({ label: "unknown", holding: "paid", action: "add_seat" })).toBe(false);
  });
});

describe("RA-8667: addonControl is the one reading of a verdict into a control", () => {
  const TABLE = [
    ["buy", "checkout"],
    ["add_seat", "checkout"],
    ["choose_plan", "choose_plan"],
    ["manage", "manage"],
    ["ask_owner", null],
    ["none", null],
  ] as const;
  for (const [action, control] of TABLE) {
    it(`${action} gives ${String(control)}`, () => {
      expect(addonControl({ action })).toBe(control);
    });
  }
  it("no verdict gives no control", () => {
    expect(addonControl(null)).toBeNull();
    expect(addonControl(undefined)).toBeNull();
  });
});
