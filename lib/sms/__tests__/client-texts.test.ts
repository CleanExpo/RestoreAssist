import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown> & { id: string; createdAt: Date };

const m = vi.hoisted(() => ({
  job: null as unknown,
  rows: [] as Row[],
  send: vi.fn(),
  onUpdate: vi.fn(),
  onCreate: vi.fn(),
  bills: vi.fn(),
  twilio: vi.fn(),
  onLock: vi.fn(),
  locks: [] as string[],
  /** Every database call, in order. */
  ops: [] as string[],
  reach: vi.fn(),
  org: null as unknown,
  owned: vi.fn(),
  tenant: vi.fn(),
  scoped: vi.fn(),
}));

function matches(r: Row, where: Record<string, unknown>) {
  return Object.entries(where).every(([k, v]): boolean => {
    if (k === "OR") return (v as Record<string, unknown>[]).some((w) => matches(r, w));
    if (v && typeof v === "object" && "in" in (v as object)) return (v as { in: unknown[] }).in.includes(r[k]);
    if (v && typeof v === "object" && "gt" in (v as object)) return (r[k] as Date) > (v as { gt: Date }).gt;
    return r[k] === v;
  });
}

vi.mock("@/lib/prisma", () => {
  const clientCommsLog = {
    create: async ({ data }: { data: Record<string, unknown> }) => {
      m.onCreate();
      if (m.rows.some((r) => r.idempotencyKey === data.idempotencyKey)) throw new Error("unique violation");
      const row = { createdAt: new Date(), ...data, id: `log${m.rows.length + 1}` } as Row;
      m.rows.push(row);
      return { id: row.id };
    },
    update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      m.ops.push("write");
      m.onUpdate();
      return Object.assign(m.rows.find((r) => r.id === where.id)!, data);
    },
    findFirst: async ({ where }: { where: Record<string, unknown> }) =>
      [...m.rows].reverse().find((r) => matches(r, where)) ?? null,
  };
  const tx = {
    inspection: {
      findFirst: async (q: { where: unknown }) => {
        m.ops.push("permission");
        m.scoped(q.where);
        return m.job;
      },
    },
    clientCommsLog,
    // The real lock returns void, which $queryRaw cannot read: it must not be used.
    $queryRaw: async () => {
      throw new Error("Failed to deserialize column of type 'void'");
    },
    $executeRaw: async (_s: TemplateStringsArray, key: string) => {
      m.locks.push(key);
      m.onLock();
      return 1;
    },
  };
  return {
    prisma: {
      inspection: { findUnique: async () => m.job, findFirst: tx.inspection.findFirst },
      organization: { findUnique: async (q: { where: { id: string } }) => (typeof m.org === "function" ? m.org(q.where.id) : m.org), findMany: m.owned },
      clientCommsLog,
      $transaction: async (work: (t: typeof tx) => unknown) => work(tx),
    },
  };
});
vi.mock("@/lib/auth/assert-tenancy", () => ({}));
vi.mock("@/lib/organization-credits", () => ({ resourceBillsToCaller: m.bills, getResourceTenant: m.tenant }));
vi.mock("../twilio-client", async (orig) => {
  const real = await orig<typeof import("../twilio-client")>();
  return {
    TwilioSendError: real.TwilioSendError,
    isDefinitiveSmsFailure: real.isDefinitiveSmsFailure,
    resolveJobTwilio: m.twilio,
    sendResolvedSms: m.send,
  };
});

import { TwilioSendError } from "../twilio-client";
import { maskMobile, sendClientText } from "../client-texts";
import { toMobileE164 } from "../text-permission";

const T0 = new Date("2026-12-17T00:29:59Z");
const TWILIO = { workspaceId: "ws_job", accountSid: "AC1", authToken: "t", fromNumber: "+61400000000" };
const CLIENT_AT = new Date("2026-11-01T00:00:00Z");
const SCOPE = { technicianId: "tech_1" };
const reach = () => m.reach();
const onTheWay = (now = T0) =>
  sendClientText({ inspectionId: "insp_1", actorUserId: "tech_1", scope: reach, kind: "ON_THE_WAY", now });
beforeEach(() => {
  vi.clearAllMocks();
  m.rows = [];
  m.locks = [];
  m.ops = [];
  m.job = {
    userId: "owner_1",
    createdAt: new Date("2026-12-01T00:00:00Z"),
    smsUpdatesEnabled: true,
    smsConsentMobile: "+61487654678",
    insuredPhone: null,
    inspectionNumber: "NIR-2026-12-AB12CD",
    isSample: false,
    client: { id: "job_client", email: "client@brisbanehomes.com.au", isSample: false, phone: "0487 654 678", pulseOptOut: false, userId: "owner_1", createdAt: CLIENT_AT },
    report: null,
  };
  m.org = { name: "Brisbane Water Rescue", timezone: "Australia/Brisbane", country: "AU" };
  m.tenant.mockResolvedValue({ ownerId: "owner_1", organizationId: "org_1" });
  m.reach.mockResolvedValue(SCOPE);
  m.bills.mockResolvedValue(true);
  m.twilio.mockResolvedValue({ ok: true, twilio: TWILIO });
  m.send.mockResolvedValue({ sid: "SM1", status: "queued" });
});

describe("client mobiles, read by the business's country", () => {
  it("AU business: 04 mobiles only; a Sydney 02 landline is not an NZ mobile", () => {
    expect(toMobileE164("0487 654 678", "AU")).toBe("+61487654678");
    expect(toMobileE164("02 9265 9333", "AU")).toBeNull();
    expect(toMobileE164("07 3000 0000", "AU")).toBeNull();
  });
  it("NZ business: 02 mobiles; international numbers are trusted either way", () => {
    expect(toMobileE164("021 234 5678", "NZ")).toBe("+64212345678");
    expect(toMobileE164("+64 21 234 5678", "AU")).toBe("+64212345678");
    expect(toMobileE164("+61 487 654 678", "NZ")).toBe("+61487654678");
  });
  it("masks the number in the log", () => {
    expect(maskMobile("+61487654678")).toBe("+614•••••678");
  });
});

describe("on my way", () => {
  it("texts from the JOB's business account, with a masked number in the log", async () => {
    expect(await onTheWay()).toEqual({ status: "SUBMITTED" });
    expect(m.twilio).toHaveBeenCalledWith({ userId: "owner_1", createdAt: expect.any(Date) });
    expect(m.send).toHaveBeenCalledWith(TWILIO, {
      to: "+61487654678",
      body: "Brisbane Water Rescue: your technician is on the way to your property now.",
    });
    expect(m.rows[0]).toMatchObject({ channel: "SMS", status: "SUBMITTED", providerMessageId: "SM1", recipientClientId: "job_client", recipient: "+614•••••678" });
    expect(JSON.stringify(m.rows)).not.toContain("487654678");
    expect(m.locks).toEqual(["client-sms:insp_1:ON_THE_WAY"]);
  });

  it("one per rolling 30 minutes: 10:29:59 and 10:30:00 send once", async () => {
    await onTheWay(T0);
    expect(await onTheWay(new Date(T0.getTime() + 1000))).toEqual({ status: "ALREADY_SENT" });
    expect(m.send).toHaveBeenCalledTimes(1);
    expect(await onTheWay(new Date(T0.getTime() + 31 * 60 * 1000))).toEqual({ status: "SUBMITTED" });
  });

  it.each([0, 2])("suppresses texts when the tenant has no organisation and the owner owns %i", async (count) => {
    m.tenant.mockResolvedValue({ ownerId: "owner_1", organizationId: null });
    m.owned.mockResolvedValue(Array(count).fill(m.org));
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "BUSINESS_UNCLEAR" });
    expect(m.twilio).not.toHaveBeenCalled();
    expect(m.send).not.toHaveBeenCalled();
  });

  it("uses the tenant owner's only organisation", async () => {
    m.tenant.mockResolvedValue({ ownerId: "owner_2", organizationId: null });
    m.owned.mockResolvedValue([m.org]);
    expect(await onTheWay()).toEqual({ status: "SUBMITTED" });
    expect(m.owned).toHaveBeenCalledWith(expect.objectContaining({ where: { ownerId: "owner_2" }, take: 2 }));
  });

  it("suppresses a changed mobile for the same client after the lock", async () => {
    m.onLock.mockImplementationOnce(() => {
      (m.job as { client: { phone: string } }).client.phone = "0499 123 456";
    });
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "NUMBER_CHANGED" });
    expect(m.send).not.toHaveBeenCalled();
    expect(m.rows).toMatchObject([{ status: "SUPPRESSED", suppressionReason: "NUMBER_CHANGED" }]);
  });

  it("keeps the job cooldown after a client change", async () => {
    await onTheWay();
    Object.assign(m.job as object, { smsConsentMobile: "+61499123456", client: { id: "new", phone: "0499 123 456", pulseOptOut: false, userId: "owner_1", createdAt: CLIENT_AT } });
    expect(await onTheWay()).toEqual({ status: "ALREADY_SENT" });
    expect(m.send).toHaveBeenCalledTimes(1);
  });

  it("keeps the job cooldown after the same client's mobile changes", async () => {
    await onTheWay();
    Object.assign(m.job as object, { smsConsentMobile: "+61499123456", client: { id: "job_client", phone: "0499 123 456", pulseOptOut: false, userId: "owner_1", createdAt: CLIENT_AT } });
    expect(await onTheWay()).toEqual({ status: "ALREADY_SENT" });
    expect(m.send).toHaveBeenCalledTimes(1);
  });

  it("an account disconnected while the caller's access is re-checked is not used", async () => {
    m.onLock.mockImplementationOnce(() => {
      m.reach.mockResolvedValueOnce(SCOPE).mockImplementationOnce(async () => {
        m.twilio.mockResolvedValue({ ok: false, reason: "NOT_CONNECTED", message: "x" });
        return SCOPE;
      });
    });
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "NOT_CONNECTED" });
    expect(m.send).not.toHaveBeenCalled();
  });

  it("a caller who loses the right to text during the final check sends nothing", async () => {
    m.onLock.mockImplementationOnce(() => {
      m.bills.mockImplementationOnce(async () => { m.reach.mockResolvedValue(null); return true; });
    });
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "ACCESS_CHANGED" });
    expect(m.send).not.toHaveBeenCalled();
  });

  it("the permission check is the last thing before the text goes, with no write in between", async () => {
    m.send.mockImplementationOnce(async () => {
      expect(m.ops.at(-1)).toBe("permission");
      return { sid: "SM1", status: "queued" };
    });
    expect(await onTheWay()).toEqual({ status: "SUBMITTED" });
  });

  describe("an owner with more than one organisation", () => {
    const ORGS = { org_1: { id: "org_1", name: "Brisbane Water Rescue", country: "AU" }, org_2: { id: "org_2", name: "Gold Coast Dry", country: "AU" } };
    /** The organisation each record is known to belong to; null when only the owner is known. */
    const belongs = (job: "org_1" | null, client: "org_1" | "org_2" | null) => {
      m.owned.mockResolvedValue([ORGS.org_1, ORGS.org_2]);
      m.org = (id: string) => ORGS[id as keyof typeof ORGS];
      m.tenant.mockImplementation(async (_creator: string, at: Date) => ({ ownerId: "owner_1", organizationId: at === CLIENT_AT ? client : job }));
    };

    it("texts when the job and client are both known to be the same one's", async () => {
      belongs("org_1", "org_1");
      expect(await onTheWay()).toEqual({ status: "SUBMITTED" });
    });

    it.each<["org_1" | null, "org_2" | null, string]>([
      ["org_1", "org_2", "CLIENT_NOT_OURS"],
      ["org_1", null, "CLIENT_BUSINESS_UNCLEAR"],
      [null, "org_2", "BUSINESS_UNCLEAR"],
      [null, null, "BUSINESS_UNCLEAR"],
    ])("sends nothing for a job of %s and a client of %s", async (job, client, reason) => {
      belongs(job, client);
      expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason });
      expect(m.rows).toMatchObject([{ recipientClientId: null, recipient: "(none)" }]);
      expect(m.send).not.toHaveBeenCalled();
    });
  });

  it("a request that waited for the lock starts its 30 minutes when it sends", async () => {
    vi.useFakeTimers({ now: T0, toFake: ["Date"] });
    try {
      m.onLock.mockImplementationOnce(() => vi.setSystemTime(T0.getTime() + 60_000));
      await sendClientText({ inspectionId: "insp_1", actorUserId: "tech_1", scope: reach, kind: "ON_THE_WAY" });
      expect(m.rows[0].createdAt).toEqual(new Date(T0.getTime() + 60_000));
    } finally {
      vi.useRealTimers();
    }
  });

  describe("the 30 minutes run from the hand-over to Twilio, not from the claim", () => {
    const tap = () => sendClientText({ inspectionId: "insp_1", actorUserId: "tech_1", scope: reach, kind: "ON_THE_WAY" });
    const at = (ms: number) => vi.setSystemTime(T0.getTime() + ms);
    const MIN = 60_000;
    beforeEach(() => { vi.useFakeTimers({ now: T0, toFake: ["Date"] }); });
    afterEach(() => { vi.useRealTimers(); });
    /** The check after the claim takes this long. */
    const slowCheck = (ms: number) =>
      m.onLock.mockImplementationOnce(() => {
        m.twilio.mockImplementationOnce(async () => { at(ms); return { ok: true, twilio: TWILIO }; });
      });

    it.each<[string, () => void, string, string]>([
      ["sent", () => {}, "SUBMITTED", "ALREADY_SENT"],
      ["with an unknown result", () => m.send.mockRejectedValueOnce(new Error("timeout")), "UNCONFIRMED", "UNCONFIRMED"],
    ])("a slow text %s still holds off the next one for a full 30 minutes", async (_how, arrange, first, second) => {
      slowCheck(MIN);
      arrange();
      expect(await tap()).toEqual({ status: first });
      at(30 * MIN + 30_000); // 30.5 minutes after the claim, 29.5 after the hand-over
      expect(await tap()).toEqual({ status: second });
      expect(m.send).toHaveBeenCalledTimes(1);
      at(31 * MIN + 1);
      expect(await tap()).toEqual({ status: "SUBMITTED" });
    });

    it.each([[[]], [[10 * MIN]]])("a crash mid-send still holds off the next text for 30 minutes (taps before: %j)", async (earlier) => {
      slowCheck(MIN);
      // The server stops: nothing after the hand-over is written.
      m.onUpdate.mockImplementationOnce(() => { throw new Error("gone"); });
      await tap();
      for (const ms of earlier) {
        at(ms);
        expect(await tap()).toEqual({ status: "UNCONFIRMED" });
      }
      at(30 * MIN + 30_000);
      expect(await tap()).toEqual({ status: "UNCONFIRMED" });
      expect(m.send).toHaveBeenCalledTimes(1);
    });

    it("a request that stalled long enough to lose its claim sends nothing", async () => {
      slowCheck(31 * MIN);
      expect(await tap()).toEqual({ status: "FAILED" });
      expect(m.send).not.toHaveBeenCalled();
    });
  });

  it("re-checks the caller's reach after the lock: a technician reassigned while waiting sends nothing", async () => {
    m.onLock.mockImplementationOnce(() => { m.job = null; });
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "ACCESS_CHANGED" });
    expect(m.scoped).toHaveBeenCalledWith({ AND: [{ id: "insp_1" }, SCOPE] });
    expect(m.send).not.toHaveBeenCalled();
  });

  it("keeps the cooldown for older SENT rows", async () => {
    await onTheWay();
    m.rows[0].status = "SENT";
    expect(await onTheWay()).toEqual({ status: "ALREADY_SENT" });
    expect(m.send).toHaveBeenCalledTimes(1);
  });

  it("a job of another business is never texted or billed from here", async () => {
    m.bills.mockResolvedValue(false);
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "NOT_THIS_BUSINESS" });
    expect(m.twilio).not.toHaveBeenCalled();
    expect(m.send).not.toHaveBeenCalled();
  });

  it("ignores the report client's number and opt-out", async () => {
    Object.assign(m.job as object, { report: { client: { phone: "0499 123 456", pulseOptOut: true } } });
    expect(await onTheWay()).toEqual({ status: "SUBMITTED" });
    expect(m.send).toHaveBeenCalledWith(TWILIO, expect.objectContaining({ to: "+61487654678" }));
  });

  it.each([
    null,
    { id: "job_client", phone: null, userId: "owner_1", createdAt: CLIENT_AT },
    { id: "job_client", phone: "02 9265 9333", userId: "owner_1", createdAt: CLIENT_AT },
  ])(
    "never falls back to the report or insured number (%j)",
    async (client) => {
      Object.assign(m.job as object, {
        client,
        insuredPhone: "0499 123 456",
        report: { isSample: false, client: { phone: "0499 000 111" } },
      });
      expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "NO_MOBILE" });
      expect(m.rows).toMatchObject([{ status: "SUPPRESSED", recipientClientId: client?.id ?? null, recipient: "(none)" }]);
      expect(m.send).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])("a client swapped in while waiting is not texted, even a permitted one (opted out: %s)", async (pulseOptOut) => {
    m.onLock.mockImplementationOnce(() => {
      Object.assign(m.job as object, {
        smsConsentMobile: "+61499123456",
        client: { id: "new", phone: "0499 123 456", pulseOptOut, userId: "owner_1", createdAt: CLIENT_AT },
      });
    });
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: pulseOptOut ? "CLIENT_OPTED_OUT" : "ACCESS_CHANGED" });
    // The record stays about the client the claim was made for.
    expect(m.rows).toMatchObject([{ status: "SUPPRESSED", recipientClientId: "job_client" }]);
    expect(m.send).not.toHaveBeenCalled();
  });

  it("honours an opt-out that arrives while waiting for the lock", async () => {
    m.onLock.mockImplementationOnce(() => {
      (m.job as { client: { pulseOptOut: boolean } }).client.pulseOptOut = true;
    });
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "CLIENT_OPTED_OUT" });
    expect(m.send).not.toHaveBeenCalled();
  });

  it("a job with only email updates on is never texted; sends once texts are on", async () => {
    Object.assign(m.job as object, { pulseEnabled: true, smsUpdatesEnabled: false });
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "UPDATES_OFF" });
    (m.job as { smsUpdatesEnabled: boolean }).smsUpdatesEnabled = true;
    expect(await onTheWay(new Date(T0.getTime() + 1000))).toEqual({ status: "SUBMITTED" });
  });

  it("suppresses when consent is withdrawn while waiting for the lock", async () => {
    m.onLock.mockImplementationOnce(() => { Object.assign(m.job as object, { smsUpdatesEnabled: false }); });
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "UPDATES_OFF" });
    expect(m.rows).toMatchObject([{ status: "SUPPRESSED", recipientClientId: "job_client" }]);
    expect(m.send).not.toHaveBeenCalled();
  });

  it("returns FAILED when the suppression log cannot be written", async () => {
    Object.assign(m.job as object, { smsUpdatesEnabled: false });
    m.onCreate.mockImplementationOnce(() => { throw new Error("log unavailable"); });
    await expect(onTheWay()).resolves.toEqual({ status: "FAILED" });
  });

  it("gives the reason to both of two refused taps in the same millisecond", async () => {
    Object.assign(m.job as object, { smsUpdatesEnabled: false });
    const refused = { status: "SUPPRESSED", reason: "UPDATES_OFF" };
    expect(await Promise.all([onTheWay(), onTheWay()])).toEqual([refused, refused]);
    expect(m.rows).toHaveLength(2);
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["the job is marked as a sample", { isSample: true }, {}],
    ["its report is a sample", { report: { isSample: true } }, {}],
    ["its client is a sample", {}, { isSample: true }],
    ["its client has a demo or reserved email", {}, { email: "sarah.thompson@example.com" }],
    ["its number is the admin demo's", { inspectionNumber: "NIR-2026-04-DEMO-admin_1" }, {}],
    ["its number is the seed script's", { inspectionNumber: "NIR-2026-04-DEMO" }, {}],
    ["it is the Play Store reviewer's", { inspectionNumber: "NIR-2026-05-PLAY1" }, {}],
    ["it is the App Store reviewer's first", { inspectionNumber: "NIR-2026-04-RVW1" }, {}],
    ["it is the App Store reviewer's second", { inspectionNumber: "NIR-2026-04-RVW2" }, {}],
    ["a test helper made it", { inspectionNumber: "TEST-test-inspection" }, {}],
    ["it is the reference claim", { inspectionNumber: "V1-ref" }, {}],
    ["it is the reference claim's incomplete job", { inspectionNumber: "GAP-ref" }, {}],
    ["the mobile is the old admin demo one", { smsConsentMobile: "+61412345678" }, { phone: "0412 345 678" }],
    ["the mobile is the old sample client's", { smsConsentMobile: "+61400000000" }, { phone: "+61 400 000 000" }],
    ["the mobile is reserved for fiction", { smsConsentMobile: "+61491570006" }, { phone: "0491 570 006" }],
  ])("a demo job never sends a text: %s", async (_why, job, client) => {
    Object.assign(m.job as object, job);
    Object.assign((m.job as { client: object }).client, client);
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "DEMO_JOB" });
    expect(m.send).not.toHaveBeenCalled();
  });

  // The accounting import gives a client without an email one of these.
  describe.each(["ext-int_1-42@client.invalid", "ext-int_1-42@client.local"])("an imported client with the placeholder %s", (email) => {
    beforeEach(() => { Object.assign((m.job as { client: object }).client, { email }); });

    it("is texted: a missing email does not make a demo", async () => {
      expect(await onTheWay()).toEqual({ status: "SUBMITTED" });
      expect(m.send).toHaveBeenCalledTimes(1);
    });

    it.each<[string, Record<string, unknown>]>([
      ["marked as a sample", { isSample: true }],
      ["numbered as a demo", { inspectionNumber: "NIR-2026-04-DEMO-admin_1" }],
    ])("is still refused on a job %s", async (_why, job) => {
      Object.assign(m.job as object, job);
      expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "DEMO_JOB" });
      expect(m.send).not.toHaveBeenCalled();
    });
  });

  it("a real job whose mobile only looks like the fictional ones still sends", async () => {
    Object.assign(m.job as object, { smsConsentMobile: "+61491570007" });
    (m.job as { client: { phone: string } }).client.phone = "0491 570 007";
    expect(await onTheWay()).toEqual({ status: "SUBMITTED" });
    expect(m.send).toHaveBeenCalledTimes(1);
  });

  it("without the add-on or Twilio: nothing sent", async () => {
    m.twilio.mockResolvedValue({ ok: false, reason: "ADDON_INACTIVE", message: "x" });
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "ADDON_INACTIVE" });
    expect(m.send).not.toHaveBeenCalled();
  });

  it("someone removed from the business while waiting cannot spend its credit", async () => {
    m.onLock.mockImplementationOnce(() => { m.bills.mockResolvedValue(false); });
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "NOT_THIS_BUSINESS" });
    expect(m.rows).toMatchObject([{ status: "SUPPRESSED", suppressionReason: "NOT_THIS_BUSINESS" }]);
    expect(m.send).not.toHaveBeenCalled();
  });

  it("a client who belongs to another business is never texted", async () => {
    m.bills.mockImplementation(async (_caller, r: { createdAt: Date }) => r.createdAt !== CLIENT_AT);
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "CLIENT_NOT_OURS" });
    expect(m.bills).toHaveBeenCalledWith("tech_1", expect.objectContaining({ userId: "owner_1", createdAt: CLIENT_AT }));
    // Nothing about them is logged, and their opt-out or number is not hinted at.
    expect(m.rows).toMatchObject([{ recipientClientId: null, recipient: "(none)" }]);
    expect(m.send).not.toHaveBeenCalled();
  });

  it("a client changed to another business's while waiting is not texted either", async () => {
    const foreign = new Date("2026-10-01T00:00:00Z");
    m.bills.mockImplementation(async (_caller, r: { createdAt: Date }) => r.createdAt !== foreign);
    m.onLock.mockImplementationOnce(() => {
      Object.assign((m.job as { client: object }).client, { createdAt: foreign });
    });
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "CLIENT_NOT_OURS" });
    expect(m.send).not.toHaveBeenCalled();
  });

  it("nothing about another business's client swapped in during the wait is logged", async () => {
    const foreign = new Date("2026-10-01T00:00:00Z");
    m.bills.mockImplementation(async (_caller, r: { createdAt: Date }) => r.createdAt !== foreign);
    m.onLock.mockImplementationOnce(() => {
      Object.assign(m.job as object, {
        client: { id: "foreign", phone: "0499 123 456", pulseOptOut: true, userId: "owner_9", createdAt: foreign },
      });
    });
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "CLIENT_NOT_OURS" });
    expect(JSON.stringify(m.rows)).not.toContain("foreign");
    expect(JSON.stringify(m.rows)).not.toContain(maskMobile("+61499123456"));
  });

  it.each(["failed", "undelivered", "canceled"])("a message Twilio answers as %s is a failure, and a retry can send", async (status) => {
    m.send.mockResolvedValueOnce({ sid: "SM0", status });
    expect(await onTheWay()).toEqual({ status: "FAILED" });
    expect(m.rows[0]).toMatchObject({ status: "FAILED", suppressionReason: `twilio_${status}` });
    expect(await onTheWay(new Date(T0.getTime() + 1000))).toEqual({ status: "SUBMITTED" });
  });

  it("reads consent after the account, so an opt-out during that read is honoured", async () => {
    m.twilio.mockImplementationOnce(async () => {
      (m.job as { client: { pulseOptOut: boolean } }).client.pulseOptOut = true;
      return { ok: true, twilio: TWILIO };
    });
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "CLIENT_OPTED_OUT" });
    expect(m.send).not.toHaveBeenCalled();
  });

  it("an account disconnected while waiting for the lock is never used, and frees the job", async () => {
    m.onLock.mockImplementationOnce(() => {
      m.twilio.mockResolvedValueOnce({ ok: false, reason: "NOT_CONNECTED", message: "x" });
    });
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "NOT_CONNECTED" });
    expect(m.rows).toMatchObject([{ status: "SUPPRESSED", suppressionReason: "NOT_CONNECTED" }]);
    expect(m.send).not.toHaveBeenCalled();
    expect(await onTheWay(new Date(T0.getTime() + 1000))).toEqual({ status: "SUBMITTED" });
  });

  it("an account that cannot be read sends nothing and frees the job", async () => {
    m.onLock.mockImplementationOnce(() => { m.twilio.mockRejectedValueOnce(new Error("db down")); });
    expect(await onTheWay()).toEqual({ status: "FAILED" });
    expect(m.rows).toMatchObject([{ status: "FAILED" }]);
    expect(m.send).not.toHaveBeenCalled();
    expect(await onTheWay(new Date(T0.getTime() + 1000))).toEqual({ status: "SUBMITTED" });
  });

  it("returns UNCONFIRMED if logging fails after dispatch", async () => {
    m.onUpdate.mockImplementationOnce(() => { throw new Error("log unavailable"); });
    expect(await onTheWay()).toEqual({ status: "UNCONFIRMED" });
    expect(m.send).toHaveBeenCalledTimes(1);
    expect(m.onUpdate).toHaveBeenCalledTimes(1);
  });

  it("a definite refusal frees the claim; a retry can send", async () => {
    m.send.mockRejectedValueOnce(new TwilioSendError("Twilio refused the message (400)", 400, 21211));
    expect(await onTheWay()).toEqual({ status: "FAILED" });
    expect(m.rows[0]).toMatchObject({ status: "FAILED", suppressionReason: "twilio_21211" });
    expect(await onTheWay(new Date(T0.getTime() + 1000))).toEqual({ status: "SUBMITTED" });
  });

  it("a Twilio 5xx is uncertain (a gateway may fail after Twilio took it): never resent", async () => {
    m.send.mockRejectedValueOnce(new TwilioSendError("Twilio error (502)", 502, null));
    expect(await onTheWay()).toEqual({ status: "UNCONFIRMED" });
    expect(await onTheWay(new Date(T0.getTime() + 1000))).toEqual({ status: "UNCONFIRMED" });
    expect(m.send).toHaveBeenCalledTimes(1);
  });

  it("reads the number by the JOB's business country and names that business", async () => {
    m.org = { name: "Auckland Dry", timezone: "Pacific/Auckland", country: "NZ" };
    Object.assign(m.job as object, { smsConsentMobile: "+64212345678" });
    (m.job as { client: { phone: string } }).client.phone = "021 234 5678";
    expect(await onTheWay()).toEqual({ status: "SUBMITTED" });
    expect(m.tenant).toHaveBeenCalledWith("owner_1", expect.any(Date));
    expect(m.send.mock.calls[0][1]).toEqual({
      to: "+64212345678",
      body: "Auckland Dry: your technician is on the way to your property now.",
    });
  });

  it("an uncertain outcome keeps the claim, so it is never sent twice", async () => {
    m.send.mockRejectedValueOnce(new Error("The operation was aborted due to timeout"));
    expect(await onTheWay()).toEqual({ status: "UNCONFIRMED" });
    expect(await onTheWay(new Date(T0.getTime() + 1000))).toEqual({ status: "UNCONFIRMED" });
    expect(m.send).toHaveBeenCalledTimes(1);
  });
});
