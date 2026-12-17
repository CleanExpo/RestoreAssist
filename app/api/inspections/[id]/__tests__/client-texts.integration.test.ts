/**
 * "On my way" texts (Voice + Phone + SMS add-on): who may see and use them,
 * on real rows. The consent mobile never leaves the server, the switch is
 * offered only to a caller whose change would be accepted, a reassigned
 * technician's reach is gone, and consent ends with the client.
 *
 * Runs only when DATABASE_URL is set (`npm run test:db`). Session is mocked;
 * Prisma is real. No text is sent: nothing here has Twilio connected.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn(async () => null) }));

import { prisma } from "@/lib/prisma";
import { assertInspectionAssignedWrite } from "@/lib/auth/assert-tenancy";
import { GET, PATCH } from "../route";
import { POST as onTheWay } from "../on-the-way/route";
import { DELETE as deleteClient } from "../../../clients/[id]/route";

const S = `sms-${Date.now().toString(36)}`;
const E164 = "+61487654678";
const ids = { owner: "", manager: "", techA: "", techB: "", org: "", client: "", inspection: "" };

const roles: Record<string, string> = {};
function as(userId: string) {
  getServerSession.mockResolvedValue({ user: { id: userId, role: roles[userId] } });
}
const ctx = () => ({ params: Promise.resolve({ id: ids.inspection }) });
const url = () => `http://localhost/api/inspections/${ids.inspection}`;

/** The owner turns texts on for the linked client, as the page does. */
function turnOn() {
  as(ids.owner);
  return PATCH(
    new NextRequest(url(), {
      method: "PATCH",
      body: JSON.stringify({ smsUpdatesEnabled: true, smsClientId: ids.client, smsMobile: "0487 654 678" }),
    }),
    ctx(),
  );
}

async function open(userId: string) {
  as(userId);
  const res = await GET(new NextRequest(url()), ctx());
  expect(res.status).toBe(200);
  const text = await res.text();
  return { text, inspection: JSON.parse(text).inspection };
}

describe.skipIf(!process.env.DATABASE_URL)("client texts on a job", () => {
  beforeAll(async () => {
    for (const [key, role] of [
      ["owner", "ADMIN"],
      ["manager", "MANAGER"],
      ["techA", "USER"],
      ["techB", "USER"],
    ] as const) {
      const user = await prisma.user.create({
        data: { email: `${S}-${key}@test.local`, role, subscriptionStatus: "ACTIVE" },
      });
      ids[key] = user.id;
      roles[user.id] = role;
    }
    ids.org = (
      await prisma.organization.create({ data: { name: S, ownerId: ids.owner, country: "AU" } })
    ).id;
    await prisma.user.updateMany({
      where: { id: { in: [ids.owner, ids.manager, ids.techA, ids.techB] } },
      data: { organizationId: ids.org },
    });
  });

  beforeEach(async () => {
    await prisma.inspection.deleteMany({ where: { userId: ids.owner } });
    await prisma.client.deleteMany({ where: { userId: ids.owner } });
    ids.client = (
      await prisma.client.create({
        data: { name: S, email: `client@${S}.com.au`, phone: "0487 654 678", userId: ids.owner },
      })
    ).id;
    ids.inspection = (
      await prisma.inspection.create({
        data: {
          inspectionNumber: `${S}-${ids.client}`,
          propertyAddress: "7 Text St",
          propertyPostcode: "4000",
          userId: ids.owner,
          technicianId: ids.techA,
          clientId: ids.client,
          smsUpdatesEnabled: true,
          smsConsentMobile: E164,
        },
      })
    ).id;
  });

  afterAll(async () => {
    const users = [ids.owner, ids.manager, ids.techA, ids.techB].filter(Boolean);
    await prisma.inspection.deleteMany({ where: { userId: { in: users } } });
    await prisma.client.deleteMany({ where: { userId: { in: users } } });
    await prisma.user.updateMany({ where: { id: { in: users } }, data: { organizationId: null } });
    if (ids.org) await prisma.organization.deleteMany({ where: { id: ids.org } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  it("the consent mobile is in no whole-row read, and is read only when named", async () => {
    const whole = await prisma.inspection.findUnique({ where: { id: ids.inspection } });
    expect(whole).toMatchObject({ smsUpdatesEnabled: true });
    expect(whole).not.toHaveProperty("smsConsentMobile");
    expect(
      await prisma.inspection.findUnique({
        where: { id: ids.inspection },
        select: { smsConsentMobile: true },
      }),
    ).toEqual({ smsConsentMobile: E164 });
  });

  it("the technician opens the job without the client's mobile in any form", async () => {
    const { text, inspection } = await open(ids.techA);
    expect(text).not.toContain("487654678");
    expect(text).not.toContain("0487 654 678");
    expect(inspection.canManageTexts).toBe(false);
  });

  it("the owner is offered the switch; a manager who cannot edit the job is not", async () => {
    const owner = await open(ids.owner);
    expect(owner.inspection).toMatchObject({ canManageTexts: true, client: { phone: "0487 654 678" } });
    expect(owner.text).not.toContain("smsConsentMobile");

    const manager = await open(ids.manager);
    expect(manager.inspection.canManageTexts).toBe(false);
    expect(manager.text).not.toContain("0487 654 678");
    // The offer matches the gate: the same manager's change is refused.
    const res = await PATCH(
      new NextRequest(url(), { method: "PATCH", body: JSON.stringify({ smsUpdatesEnabled: false }) }),
      ctx(),
    );
    expect(res.status).toBe(404);
  });

  it("the page gives the sender's reason, and the switch is refused for the same one", async () => {
    // This organisation has no add-on, so nothing would go although the switch is saved as on.
    const { inspection } = await open(ids.owner);
    expect(inspection.smsUpdatesEnabled).toBe(true);
    expect(inspection.texts).toMatchObject({ on: false, canTurnOn: false, reason: expect.stringMatching(/add-on/) });
    const res = await turnOn();
    expect(res.status).toBe(409);
    expect((await res.json()).error.message).toBe(inspection.texts.reason);
  });

  it("a demo job is refused everywhere, before plan or add-on are considered", async () => {
    await prisma.inspection.update({ where: { id: ids.inspection }, data: { isSample: true } });
    expect((await open(ids.owner)).inspection.texts).toMatchObject({ on: false, canTurnOn: false, reason: expect.stringMatching(/demo job/) });
    const res = await turnOn();
    expect(res.status).toBe(409);
    expect((await res.json()).error.message).toMatch(/demo job/);
    as(ids.techA);
    const tap = await onTheWay(new NextRequest(`${url()}/on-the-way`, { method: "POST" }), ctx());
    expect((await tap.json()).data).toMatchObject({ status: "SUPPRESSED", reason: "DEMO_JOB" });
  });

  it("texts cannot be turned on for a job from before its technician joined", async () => {
    // techB has no accepted invite, so a job they created is not provably this business's.
    await prisma.inspection.update({
      where: { id: ids.inspection },
      data: { userId: ids.techB, smsUpdatesEnabled: false, smsConsentMobile: null },
    });
    try {
      const { inspection } = await open(ids.owner);
      expect(inspection.texts).toMatchObject({ on: false, canTurnOn: false, reason: expect.stringMatching(/which business/) });
      expect((await turnOn()).status).toBe(409);
      expect(
        await prisma.inspection.findUnique({ where: { id: ids.inspection }, select: { smsUpdatesEnabled: true } }),
      ).toEqual({ smsUpdatesEnabled: false });
    } finally {
      await prisma.inspection.update({ where: { id: ids.inspection }, data: { userId: ids.owner } });
    }
  });

  it("an owner who cannot see the linked client is not shown their number", async () => {
    const stranger = await prisma.user.create({
      data: { email: `${S}-stranger-${ids.client}@test.local`, role: "ADMIN", subscriptionStatus: "TRIAL" },
    });
    try {
      await prisma.client.update({ where: { id: ids.client }, data: { userId: stranger.id } });
      const { text, inspection } = await open(ids.owner);
      expect(inspection.canManageTexts).toBe(true);
      expect(text).not.toContain("0487 654 678");
    } finally {
      await prisma.user.delete({ where: { id: stranger.id } });
    }
  });

  it("the assigned technician reaches the sender; a colleague is told why not", async () => {
    const tap = () => onTheWay(new NextRequest(`${url()}/on-the-way`, { method: "POST" }), ctx());
    as(ids.techA);
    const mine = await tap();
    expect(mine.status).toBe(200);
    expect((await mine.json()).data).toMatchObject({ status: "SUPPRESSED", reason: "ADDON_INACTIVE" });
    for (const colleague of [ids.manager, ids.techB]) {
      as(colleague);
      expect((await tap()).status).toBe(403);
    }
  });

  it("reassigning the job empties the first technician's scope", async () => {
    as(ids.techA);
    const tenancy = await assertInspectionAssignedWrite(await getServerSession(), ids.inspection);
    if (!tenancy.ok) throw new Error("expected the assigned technician to pass");
    const held = () =>
      prisma.inspection.findFirst({
        where: { AND: [{ id: ids.inspection }, tenancy.data.inspectionManyWhere] },
        select: { id: true },
      });
    expect(await held()).toEqual({ id: ids.inspection });
    await prisma.inspection.update({ where: { id: ids.inspection }, data: { technicianId: ids.techB } });
    expect(await held()).toBeNull();
  });

  it("deleting the client ends the text consent on the job", async () => {
    as(ids.owner);
    const res = await deleteClient(
      new NextRequest(`http://localhost/api/clients/${ids.client}`, { method: "DELETE" }),
      { params: Promise.resolve({ id: ids.client }) },
    );
    expect(res.status).toBe(200);
    expect(
      await prisma.inspection.findUnique({
        where: { id: ids.inspection },
        select: { clientId: true, smsUpdatesEnabled: true, smsConsentMobile: true },
      }),
    ).toEqual({ clientId: null, smsUpdatesEnabled: false, smsConsentMobile: null });
  });
});
