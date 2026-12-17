import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ job: null as unknown, client: vi.fn(), bills: vi.fn(), twilio: vi.fn(), write: vi.fn(), role: vi.fn(), reach: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: m.role },
    client: { findFirst: m.client },
    organization: { findUnique: async () => ({ name: "Brisbane Water Rescue", country: "AU" }) },
    inspection: { findFirst: async () => m.job },
  },
}));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  resolveClientReach: m.reach,
  resolveInspectionWrite: m.write,
}));
vi.mock("@/lib/organization-credits", () => ({
  getResourceTenant: async () => ({ organizationId: "org_1" }),
  resourceBillsToCaller: m.bills,
}));
vi.mock("../twilio-client", () => ({ resolveJobTwilio: m.twilio }));

import { clientTextControls, SUPPRESS_MESSAGE } from "../text-permission";

const AT = new Date("2026-12-01T00:00:00Z");
const show = () =>
  clientTextControls({ user: { id: "owner_1" } }, { id: "insp_1", userId: "owner_1", clientId: "client_1" });
const set = (job: object, client: object = {}) => {
  Object.assign(m.job as object, job);
  Object.assign((m.job as { client: object }).client, client);
};

beforeEach(() => {
  vi.clearAllMocks();
  m.job = {
    userId: "owner_1",
    createdAt: AT,
    inspectionNumber: "NIR-2026-12-AB12CD",
    isSample: false,
    smsUpdatesEnabled: true,
    smsConsentMobile: "+61487654678",
    report: null,
    client: { id: "client_1", phone: "0487 654 678", email: "client@brisbanehomes.com.au", isSample: false, pulseOptOut: false, userId: "owner_1", createdAt: AT },
  };
  m.client.mockResolvedValue({ phone: "0487 654 678" });
  m.bills.mockResolvedValue(true);
  m.twilio.mockResolvedValue({ ok: true, twilio: {} });
  m.write.mockResolvedValue({ ok: true });
  m.role.mockResolvedValue({ role: "ADMIN" });
  m.reach.mockResolvedValue({ ok: true, data: {} });
});

describe("what the job page shows about texts", () => {
  it("on, with the number, when a text would go", async () => {
    expect(await show()).toEqual({
      canManageTexts: true,
      client: { phone: "0487 654 678" },
      texts: { on: true, canTurnOn: false },
    });
  });

  it("off and ready to turn on, with no reason, when only the switch is off", async () => {
    set({ smsUpdatesEnabled: false });
    expect((await show()).texts).toEqual({ on: false, canTurnOn: true });
  });

  it("off with the reason after the client opts out, although it is saved as on", async () => {
    set({}, { pulseOptOut: true });
    expect((await show()).texts).toEqual({ on: false, canTurnOn: false, reason: SUPPRESS_MESSAGE.CLIENT_OPTED_OUT });
  });

  it("off, and can be turned on again, after the client's number changes", async () => {
    set({}, { phone: "0499 123 456" });
    expect((await show()).texts).toEqual({ on: false, canTurnOn: true, reason: SUPPRESS_MESSAGE.NUMBER_CHANGED });
  });

  it("off with the reason for a demo job", async () => {
    set({ isSample: true });
    expect((await show()).texts).toEqual({ on: false, canTurnOn: false, reason: SUPPRESS_MESSAGE.DEMO_JOB });
  });

  it("off with the reason for a job of another business", async () => {
    m.bills.mockResolvedValue(false);
    expect((await show()).texts).toEqual({ on: false, canTurnOn: false, reason: SUPPRESS_MESSAGE.NOT_THIS_BUSINESS });
  });

  it("shows the number the rule checked, not one read separately", async () => {
    m.client.mockResolvedValue({ id: "client_1", phone: "0499 123 456" });
    expect((await show()).client).toEqual({ phone: "0487 654 678" });
  });

  it("asks for a refresh when the client changed while the page was loading", async () => {
    set({}, { id: "client_2", phone: "0499 123 456" });
    const shown = await show();
    expect(shown.texts).toMatchObject({ on: null, canTurnOn: false, reason: expect.stringMatching(/Refresh the page/) });
    expect(JSON.stringify(shown)).not.toContain("0499");
  });

  it("cannot be turned on for a client this caller may not see, and hides the number", async () => {
    m.client.mockResolvedValue(null);
    set({ smsUpdatesEnabled: false });
    const shown = await show();
    expect(shown.texts).toMatchObject({ on: false, canTurnOn: false });
    expect(JSON.stringify(shown)).not.toContain("0487");
  });

  it.each([
    ["role", m.role, false],
    ["write access", m.write, false],
    ["client access", m.reach, true],
    ["client", m.client, true],
    ["Twilio account", m.twilio, true],
  ])("the job still opens, with texts not known rather than off, when the %s cannot be read", async (_what, lookup, canManageTexts) => {
    lookup.mockRejectedValue(new Error("db down"));
    expect(await show()).toEqual({
      // Still offered the way to turn texts off, once proven allowed to.
      canManageTexts,
      texts: { on: null, canTurnOn: false, reason: expect.stringMatching(/couldn't check/) },
    });
  });

  it("a manager who cannot edit the job is offered nothing (D-023)", async () => {
    m.write.mockResolvedValue({ ok: false, status: 404 });
    expect(await show()).toEqual({ canManageTexts: false });
  });
});
