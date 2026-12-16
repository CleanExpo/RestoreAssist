import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown> & { id: string; createdAt: Date };

const m = vi.hoisted(() => ({
  job: null as unknown,
  appt: null as unknown,
  rows: [] as Row[],
  send: vi.fn(),
  bills: vi.fn(),
  twilio: vi.fn(),
  onLock: vi.fn(),
  locks: [] as string[],
  org: null as unknown,
  tenant: vi.fn(),
}));

function matches(r: Row, where: Record<string, unknown>) {
  return Object.entries(where).every(([k, v]) => {
    if (v && typeof v === "object" && "in" in (v as object)) return (v as { in: unknown[] }).in.includes(r[k]);
    if (v && typeof v === "object" && "gt" in (v as object)) return (r[k] as Date) > (v as { gt: Date }).gt;
    return r[k] === v;
  });
}

vi.mock("@/lib/prisma", () => {
  const clientCommsLog = {
    create: async ({ data }: { data: Record<string, unknown> }) => {
      if (m.rows.some((r) => r.idempotencyKey === data.idempotencyKey)) throw new Error("unique violation");
      const row = { createdAt: new Date(), ...data, id: `log${m.rows.length + 1}` } as Row;
      m.rows.push(row);
      return { id: row.id };
    },
    update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) =>
      Object.assign(m.rows.find((r) => r.id === where.id)!, data),
    findFirst: async ({ where }: { where: Record<string, unknown> }) =>
      [...m.rows].reverse().find((r) => matches(r, where)) ?? null,
  };
  const tx = {
    inspection: { findUnique: async () => m.job },
    jobAppointment: { findUnique: async () => m.appt },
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
      inspection: { findUnique: async () => m.job },
      jobAppointment: { findUnique: async () => m.appt },
      organization: { findUnique: async () => m.org },
      user: { findUnique: async () => ({ organization: m.org }) },
      clientCommsLog,
      $transaction: async (work: (t: typeof tx) => unknown) => work(tx),
    },
  };
});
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
import { clientTextBody, maskMobile, sendClientText, toMobileE164 } from "../client-texts";

const T0 = new Date("2026-12-17T00:29:59Z");
const TWILIO = { workspaceId: "ws_job", accountSid: "AC1", authToken: "t", fromNumber: "+61400000000" };
const onTheWay = (now = T0) =>
  sendClientText({ inspectionId: "insp_1", actorUserId: "tech_1", kind: "ON_THE_WAY", now });
const booked = (appointmentId = "appt_1", now = T0) =>
  sendClientText({
    inspectionId: "insp_1",
    actorUserId: "owner_1",
    kind: "VISIT_BOOKED",
    appointmentId,
    now,
    timeZone: "Australia/Perth",
  });

beforeEach(() => {
  vi.clearAllMocks();
  m.rows = [];
  m.locks = [];
  m.job = {
    userId: "owner_1",
    createdAt: new Date("2026-12-01T00:00:00Z"),
    smsUpdatesEnabled: true,
    insuredPhone: null,
    client: { id: "job_client", phone: "0412 345 678", pulseOptOut: false },
    report: null,
  };
  m.org = { name: "Brisbane Water Rescue", timezone: "Australia/Brisbane", country: "AU" };
  m.tenant.mockResolvedValue({ ownerId: "owner_1", organizationId: "org_1" });
  m.appt = {
    status: "SCHEDULED",
    inspectionId: "insp_1",
    startsAt: new Date("2026-12-23T01:00:00Z"),
    endsAt: new Date("2026-12-23T02:00:00Z"),
  };
  m.bills.mockResolvedValue(true);
  m.twilio.mockResolvedValue({ ok: true, twilio: TWILIO });
  m.send.mockResolvedValue({ sid: "SM1", status: "queued" });
});

describe("client mobiles, read by the business's country", () => {
  it("AU business: 04 mobiles only; a Sydney 02 landline is not an NZ mobile", () => {
    expect(toMobileE164("0412 345 678", "AU")).toBe("+61412345678");
    expect(toMobileE164("02 9265 9333", "AU")).toBeNull();
    expect(toMobileE164("07 3000 0000", "AU")).toBeNull();
  });
  it("NZ business: 02 mobiles; international numbers are trusted either way", () => {
    expect(toMobileE164("021 234 5678", "NZ")).toBe("+64212345678");
    expect(toMobileE164("+64 21 234 5678", "AU")).toBe("+64212345678");
    expect(toMobileE164("+61 412 345 678", "NZ")).toBe("+61412345678");
  });
  it("masks the number in the log", () => {
    expect(maskMobile("+61412345678")).toBe("+614•••••678");
  });
});

describe("on my way", () => {
  it("texts from the JOB's business account, with a masked number in the log", async () => {
    expect(await onTheWay()).toEqual({ status: "SUBMITTED" });
    expect(m.twilio).toHaveBeenCalledWith({ userId: "owner_1", createdAt: expect.any(Date) });
    expect(m.send).toHaveBeenCalledWith(TWILIO, {
      to: "+61412345678",
      body: "Brisbane Water Rescue: your technician is on the way to your property now.",
    });
    expect(m.rows[0]).toMatchObject({ channel: "SMS", status: "SUBMITTED", providerMessageId: "SM1", recipientClientId: "job_client", recipient: "+614•••••678" });
    expect(JSON.stringify(m.rows)).not.toContain("412345678");
    expect(m.locks).toEqual(["client-sms:insp_1:ON_THE_WAY"]);
  });

  it("one per rolling 30 minutes: 10:29:59 and 10:30:00 send once", async () => {
    await onTheWay(T0);
    expect(await onTheWay(new Date(T0.getTime() + 1000))).toEqual({ status: "ALREADY_SENT" });
    expect(m.send).toHaveBeenCalledTimes(1);
    expect(await onTheWay(new Date(T0.getTime() + 31 * 60 * 1000))).toEqual({ status: "SUBMITTED" });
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

  it("uses the job's own client ahead of the report client (matches the client timeline)", async () => {
    (m.job as Record<string, unknown>).report = { client: { id: "report_client", phone: "0499 123 456", pulseOptOut: false } };
    await onTheWay();
    expect(m.send).toHaveBeenCalledWith(TWILIO, expect.objectContaining({ to: "+61412345678" }));
  });

  it("uses the report client only when the job has none", async () => {
    Object.assign(m.job as object, { client: null, report: { client: { id: "report_client", phone: "0499 123 456", pulseOptOut: false } } });
    await onTheWay();
    expect(m.rows[0].recipientClientId).toBe("report_client");
    expect(m.send).toHaveBeenCalledWith(TWILIO, expect.objectContaining({ to: "+61499123456" }));
  });

  it.each([
    { client: null, report: { client: { phone: null, pulseOptOut: false } } },
    { client: { phone: "02 9265 9333", pulseOptOut: false }, report: { client: { phone: "0499 000 111", pulseOptOut: false } } },
  ])("never falls back when the selected client has no mobile (%j)", async (links) => {
    Object.assign(m.job as object, links, { insuredPhone: "0499 123 456" });
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "NO_MOBILE" });
    expect(m.send).not.toHaveBeenCalled();
  });

  it("uses the insured mobile when neither client is linked", async () => {
    Object.assign(m.job as object, { client: null, insuredPhone: "0499 123 456" });
    await onTheWay();
    expect(m.rows[0].recipientClientId).toBeNull();
    expect(m.send).toHaveBeenCalledWith(TWILIO, expect.objectContaining({ to: "+61499123456" }));
  });

  it("honours the job client's opt-out even with a report client", async () => {
    Object.assign(m.job as object, {
      client: { phone: null, pulseOptOut: true },
      report: { client: { id: "report_client", phone: "0499 123 456", pulseOptOut: false } },
    });
    expect(await onTheWay()).toMatchObject({ reason: "CLIENT_OPTED_OUT" });
    expect(m.send).not.toHaveBeenCalled();
  });

  it("an opt-out on the report's client also stops it", async () => {
    (m.job as Record<string, unknown>).report = { client: { phone: null, pulseOptOut: true } };
    expect(await onTheWay()).toMatchObject({ reason: "CLIENT_OPTED_OUT" });
    expect(m.send).not.toHaveBeenCalled();
  });

  it("a job with only email updates on is never texted; sends once texts are on", async () => {
    Object.assign(m.job as object, { pulseEnabled: true, smsUpdatesEnabled: false });
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "UPDATES_OFF" });
    (m.job as { smsUpdatesEnabled: boolean }).smsUpdatesEnabled = true;
    expect(await onTheWay(new Date(T0.getTime() + 1000))).toEqual({ status: "SUBMITTED" });
  });

  it("suppresses when consent is withdrawn while waiting for the lock", async () => {
    m.onLock.mockImplementationOnce(() => { m.job = { smsUpdatesEnabled: false }; });
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "UPDATES_OFF" });
    expect(m.rows).toMatchObject([{ status: "SUPPRESSED", recipientClientId: "job_client" }]);
    expect(m.send).not.toHaveBeenCalled();
  });

  it("returns FAILED when the suppression log cannot be written", async () => {
    Object.assign(m.job as object, { smsUpdatesEnabled: false });
    await onTheWay();
    // Same timestamp and reason collide on the unique log key.
    await expect(onTheWay()).resolves.toEqual({ status: "FAILED" });
  });

  it("without the add-on or Twilio: nothing sent", async () => {
    m.twilio.mockResolvedValue({ ok: false, reason: "ADDON_INACTIVE", message: "x" });
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "ADDON_INACTIVE" });
    expect(m.send).not.toHaveBeenCalled();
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

describe("visit booked", () => {
  it("states the time in the zone the booking was made in", async () => {
    expect(await booked()).toEqual({ status: "SUBMITTED" });
    const body = m.send.mock.calls[0][1].body as string;
    expect(body).toMatch(/^Brisbane Water Rescue: your next site visit is booked for /);
    expect(body).toMatch(/9:00/); // 01:00 UTC is 9:00 am in Perth
  });

  it("a retried booking for the same time does not text again", async () => {
    await booked("appt_1");
    expect(await booked("appt_2")).toEqual({ status: "ALREADY_SENT" });
    expect(m.send).toHaveBeenCalledTimes(1);
  });

  it.each(["2026-12-23T01:00:00Z", "2026-12-23T03:00:00Z"])("suppresses a visit already started at %s", async (now) => {
    expect(await booked("appt_1", new Date(now))).toEqual({ status: "SUPPRESSED", reason: "VISIT_PASSED" });
    expect(m.rows[0]).toMatchObject({ status: "SUPPRESSED", suppressionReason: "VISIT_PASSED" });
    expect(m.send).not.toHaveBeenCalled();
  });

  it.each([
    { status: "CANCELLED", inspectionId: "insp_1" },
    { status: "SCHEDULED", inspectionId: "other" },
    null,
  ])("rechecks the booking after the lock (%j)", async (visit) => {
    m.onLock.mockImplementationOnce(() => { m.appt = visit; });
    expect(await booked()).toEqual({ status: "SUPPRESSED", reason: "NOT_SCHEDULED" });
    expect(m.rows).toHaveLength(0);
    expect(m.send).not.toHaveBeenCalled();
  });

  it("not sent for a booking cancelled before the text went", async () => {
    (m.appt as { status: string }).status = "CANCELLED";
    expect(await booked()).toEqual({ status: "SUPPRESSED", reason: "NOT_SCHEDULED" });
    expect(m.send).not.toHaveBeenCalled();
  });
});

it("message wording", () => {
  expect(clientTextBody("VISIT_BOOKED", "Acme", "Tue 23/12, 9:00–10:00 am")).toBe(
    "Acme: your next site visit is booked for Tue 23/12, 9:00–10:00 am.",
  );
});
