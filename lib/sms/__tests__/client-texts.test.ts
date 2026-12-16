import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

const m = vi.hoisted(() => ({
  job: null as unknown,
  appt: null as unknown,
  rows: [] as Array<Record<string, unknown>>,
  send: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: { findUnique: async () => m.job },
    jobAppointment: { findUnique: async () => m.appt },
    clientCommsLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (m.rows.some((r) => r.idempotencyKey === data.idempotencyKey)) {
          throw new Prisma.PrismaClientKnownRequestError("dup", { code: "P2002", clientVersion: "test" });
        }
        const row = { ...data, id: `log${m.rows.length + 1}` };
        m.rows.push(row);
        return { id: row.id };
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) =>
        Object.assign(m.rows.find((r) => r.id === where.id)!, data),
    },
  },
}));
vi.mock("../twilio-client", () => ({ sendWorkspaceSms: m.send }));

import { clientTextBody, sendClientText, toMobileE164 } from "../client-texts";

const NOW = new Date("2026-12-17T01:00:00Z");
const onTheWay = () => sendClientText({ inspectionId: "insp_1", actorUserId: "tech_1", kind: "ON_THE_WAY", now: NOW });

beforeEach(() => {
  vi.clearAllMocks();
  m.rows = [];
  m.job = {
    pulseEnabled: true,
    insuredPhone: null,
    client: { phone: "0412 345 678", pulseOptOut: false },
    user: { organization: { name: "Brisbane Water Rescue", timezone: "Australia/Brisbane", country: "AU" } },
  };
  m.appt = {
    status: "SCHEDULED",
    inspectionId: "insp_1",
    startsAt: new Date("2026-12-22T23:00:00Z"),
    endsAt: new Date("2026-12-23T00:00:00Z"),
  };
  m.send.mockResolvedValue({ ok: true, sid: "SM1", status: "queued" });
});

describe("client mobiles", () => {
  it("accepts AU and NZ mobiles only", () => {
    expect(toMobileE164("0412 345 678")).toBe("+61412345678");
    expect(toMobileE164("+61 412 345 678")).toBe("+61412345678");
    expect(toMobileE164("021 234 5678")).toBe("+64212345678");
    expect(toMobileE164("07 3000 0000")).toBeNull(); // landline
    expect(toMobileE164("")).toBeNull();
  });
});

describe("on my way", () => {
  it("texts the client from the business, once, and logs it", async () => {
    expect(await onTheWay()).toEqual({ status: "SENT" });
    expect(m.send).toHaveBeenCalledWith("tech_1", {
      to: "+61412345678",
      body: "Brisbane Water Rescue: your technician is on the way to your property now.",
    });
    expect(m.rows).toEqual([expect.objectContaining({ channel: "SMS", status: "SENT", providerMessageId: "SM1" })]);
  });

  it("a double tap sends once", async () => {
    await onTheWay();
    expect(await onTheWay()).toEqual({ status: "ALREADY_SENT" });
    expect(m.send).toHaveBeenCalledTimes(1);
  });

  it("sends nothing while client updates are off, and sends once they're on", async () => {
    (m.job as { pulseEnabled: boolean }).pulseEnabled = false;
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "UPDATES_OFF" });
    expect(m.send).not.toHaveBeenCalled();
    (m.job as { pulseEnabled: boolean }).pulseEnabled = true;
    expect(await onTheWay()).toEqual({ status: "SENT" });
  });

  it("respects the client's opt-out and needs a mobile", async () => {
    (m.job as { client: { pulseOptOut: boolean } }).client.pulseOptOut = true;
    expect(await onTheWay()).toMatchObject({ reason: "CLIENT_OPTED_OUT" });
    (m.job as { client: { pulseOptOut: boolean; phone: string } }).client = { pulseOptOut: false, phone: "07 3000 0000" };
    expect(await onTheWay()).toMatchObject({ reason: "NO_MOBILE" });
    expect(m.send).not.toHaveBeenCalled();
  });

  it("without the add-on: nothing sent, and a later retry can still send", async () => {
    m.send.mockResolvedValueOnce({ ok: false, reason: "ADDON_INACTIVE", message: "x" });
    expect(await onTheWay()).toEqual({ status: "SUPPRESSED", reason: "ADDON_INACTIVE" });
    expect(await onTheWay()).toEqual({ status: "SENT" });
  });

  it("a Twilio error never throws, and frees the key for a retry", async () => {
    m.send.mockRejectedValueOnce(new Error("Twilio refused the message (400)"));
    expect(await onTheWay()).toEqual({ status: "FAILED" });
    expect(await onTheWay()).toEqual({ status: "SENT" });
  });
});

describe("visit booked", () => {
  const booked = () =>
    sendClientText({ inspectionId: "insp_1", actorUserId: "owner_1", kind: "VISIT_BOOKED", appointmentId: "appt_1" });

  it("tells the client when, in the business's own time zone", async () => {
    expect(await booked()).toEqual({ status: "SENT" });
    const body = m.send.mock.calls[0][1].body as string;
    expect(body).toMatch(/^Brisbane Water Rescue: your next site visit is booked for /);
    expect(body).toMatch(/23/); // 23 December, Brisbane time
    expect(await booked()).toEqual({ status: "ALREADY_SENT" });
  });

  it("is not sent for a booking cancelled before the text went", async () => {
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
