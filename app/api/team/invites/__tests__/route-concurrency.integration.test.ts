/**
 * Database-backed contract for the active-invite serializable transaction.
 * Run through `npm run test:db -- <this file>`; a plain unit run skips it.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";

if (process.env.RELEASE_DB_PROFILE === "1" && !process.env.DATABASE_URL) {
  throw new Error(
    "RELEASE_DB_PROFILE requires DATABASE_URL; invite concurrency may not skip",
  );
}

const getServerSession = vi.fn();
const sendInviteEmail = vi.fn();

vi.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/csrf", () => ({ validateCsrf: () => null }));
vi.mock("@/lib/email", () => ({
  sendInviteEmail: (...args: unknown[]) => sendInviteEmail(...args),
}));
vi.mock("@/lib/app-url", () => ({
  getAppUrl: () => "https://restoreassist.app",
}));

import { assertTechnicianSeatAvailable } from "@/lib/billing/technician-seats";
import { POST } from "../route";
import { POST as RESEND } from "../[id]/resend/route";

describe.skipIf(!process.env.DATABASE_URL)(
  "POST /api/team/invites concurrent active-invite contract",
  () => {
    const runId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const adminEmail = `invite-admin-${runId}@test.local`;
    const inviteeEmail = `invite-concurrent-${runId}@test.local`;
    let userId = "";
    let organizationId = "";
    let workspaceId = "";

    beforeAll(async () => {
      const user = await prisma.user.create({
        data: {
          email: adminEmail,
          name: "Invite concurrency admin",
          role: "ADMIN",
        },
      });
      userId = user.id;
      const organization = await prisma.organization.create({
        data: { name: `Invite concurrency ${runId}`, ownerId: user.id },
      });
      organizationId = organization.id;
      await prisma.user.update({
        where: { id: user.id },
        data: { organizationId: organization.id },
      });
      // J-09: technician invites need purchased seats (0 are included).
      const workspace = await prisma.workspace.create({
        data: {
          name: `Invite concurrency ${runId}`,
          slug: `invite-concurrency-${runId}`,
          ownerId: user.id,
          status: "READY",
        },
      });
      workspaceId = workspace.id;
      await prisma.featureEntitlement.create({
        data: { workspaceId, sku: "TECHNICIAN_SEATS", active: true, seats: 10 },
      });
      getServerSession.mockResolvedValue({
        user: { id: user.id, email: user.email, role: "ADMIN" },
      });
      sendInviteEmail.mockResolvedValue({
        data: { id: "provider_receipt_1" },
        error: null,
      });
    });

    afterAll(async () => {
      if (workspaceId) {
        await prisma.workspace.delete({ where: { id: workspaceId } }).catch(() => {});
      }
      if (organizationId) {
        await prisma.userInvite.deleteMany({ where: { organizationId } });
        await prisma.organization
          .delete({ where: { id: organizationId } })
          .catch(() => {});
      }
      if (userId) {
        await prisma.user.delete({ where: { id: userId } }).catch(() => {});
      }
    });

    it("commits exactly one active invite when two requests race", async () => {
      let requestNumber = 0;
      const makeRequest = () => {
        requestNumber += 1;
        return new NextRequest("https://restoreassist.app/api/team/invites", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://restoreassist.app",
            "idempotency-key": `invite-race-${runId}-${requestNumber}`,
          },
          body: JSON.stringify({ email: inviteeEmail, role: "USER" }),
        });
      };

      const responses = await Promise.all([
        POST(makeRequest()),
        POST(makeRequest()),
      ]);
      const statuses = responses.map((response) => response.status).sort();

      expect(statuses).toEqual([200, 409]);
      expect(
        await prisma.userInvite.count({
          where: {
            organizationId,
            email: inviteeEmail,
            usedAt: null,
            expiresAt: { gt: new Date() },
          },
        }),
      ).toBe(1);
      expect(sendInviteEmail).toHaveBeenCalledTimes(1);
    });

    it("counts again when it waited behind a role change in the owner's other business", async () => {
      const second = await prisma.organization.create({
        data: { name: `Invite seat race ${runId}`, ownerId: userId },
      });
      const member = await prisma.user.create({
        data: { email: `invite-seat-race-${runId}@test.local`, role: "MANAGER", organizationId: second.id },
      });
      const email = `invite-last-seat-${runId}@test.local`;
      const taken = await prisma.userInvite.count({ where: { organizationId, usedAt: null } });
      await prisma.featureEntitlement.updateMany({ where: { workspaceId }, data: { seats: taken + 1 } });
      try {
        let answer: Promise<Response> | undefined;
        await prisma.$transaction(async (tx) => {
          await assertTechnicianSeatAvailable(tx, second.id);
          answer = POST(
            new NextRequest("https://restoreassist.app/api/team/invites", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                origin: "https://restoreassist.app",
                "idempotency-key": `seat-race-${runId}`,
              },
              body: JSON.stringify({ email, role: "USER" }),
            }),
          );
          // Until the invite is waiting for the lock this transaction holds.
          for (const began = Date.now(); ; await new Promise((r) => setTimeout(r, 20))) {
            const [{ waiting }] = await tx.$queryRaw<Array<{ waiting: number }>>`
              SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
            if (waiting > 0) break;
            if (Date.now() - began > 4000) throw new Error("the invite never waited");
          }
          await tx.user.update({ where: { id: member.id }, data: { role: "USER" } });
        });
        // Refused for want of a seat, not with an error, and no invite is left.
        expect((await answer!).status).toBe(402);
        expect(await prisma.userInvite.count({ where: { email } })).toBe(0);
      } finally {
        await prisma.featureEntitlement.updateMany({ where: { workspaceId }, data: { seats: 10 } });
        await prisma.user.delete({ where: { id: member.id } });
        await prisma.organization.delete({ where: { id: second.id } });
      }
    });

    it("brings an expired invite back only when its seat is still free", async () => {
      const made = (name: string, expiresAt: Date) =>
        prisma.userInvite.create({
          data: {
            token: `${name}-${runId}`, email: `invite-${name}-${runId}@test.local`, role: "USER",
            organizationId, createdById: userId, expiresAt,
          },
        });
      const first = await made("expired", new Date(Date.now() - 1000));
      const second = await made("newer", new Date(Date.now() + 60_000));
      const live = await prisma.userInvite.count({ where: { organizationId, usedAt: null, expiresAt: { gt: new Date() } } });
      // The newer invite has the last seat.
      await prisma.featureEntitlement.updateMany({ where: { workspaceId }, data: { seats: live } });
      // The page sends the same key until a press succeeds.
      const resend = () =>
        RESEND(
          new NextRequest(`https://restoreassist.app/api/team/invites/${first.id}/resend`, {
            method: "POST",
            headers: { origin: "https://restoreassist.app", "idempotency-key": `revive-${runId}` },
          }),
          { params: Promise.resolve({ id: first.id }) },
        );
      try {
        expect((await resend()).status).toBe(402);
        expect(await prisma.userInvite.findUnique({ where: { id: first.id } })).toMatchObject({
          token: first.token, expiresAt: first.expiresAt,
        });
        await prisma.featureEntitlement.updateMany({ where: { workspaceId }, data: { seats: live + 1 } });
        expect((await resend()).status).toBe(200);
        expect((await prisma.userInvite.findUniqueOrThrow({ where: { id: first.id } })).expiresAt > new Date()).toBe(true);
      } finally {
        await prisma.userInvite.deleteMany({ where: { id: { in: [first.id, second.id] } } });
        await prisma.featureEntitlement.updateMany({ where: { workspaceId }, data: { seats: 10 } });
      }
    });

    it("permits only one active invite identity across different organizations", async () => {
      const secondAdmin = await prisma.user.create({
        data: {
          email: `invite-admin-2-${runId}@test.local`,
          name: "Second invite admin",
          role: "ADMIN",
        },
      });
      const secondOrg = await prisma.organization.create({
        data: { name: `Second invite org ${runId}`, ownerId: secondAdmin.id },
      });
      await prisma.user.update({
        where: { id: secondAdmin.id },
        data: { organizationId: secondOrg.id },
      });
      const crossOrgEmail = `invite-cross-org-${runId}@test.local`;
      const request = (key: string) =>
        new NextRequest("https://restoreassist.app/api/team/invites", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://restoreassist.app",
            "idempotency-key": key,
          },
          body: JSON.stringify({ email: crossOrgEmail, role: "USER" }),
        });

      try {
        getServerSession.mockResolvedValue({
          user: { id: userId, email: adminEmail, role: "ADMIN" },
        });
        const first = await POST(request(`cross-org-1-${runId}`));
        getServerSession.mockResolvedValue({
          user: {
            id: secondAdmin.id,
            email: secondAdmin.email,
            role: "ADMIN",
          },
        });
        const second = await POST(request(`cross-org-2-${runId}`));

        expect([first.status, second.status]).toEqual([200, 409]);
        expect(
          await prisma.userInvite.count({
            where: {
              email: crossOrgEmail,
              usedAt: null,
              expiresAt: { gt: new Date() },
            },
          }),
        ).toBe(1);
      } finally {
        await prisma.userInvite.deleteMany({
          where: { organizationId: secondOrg.id },
        });
        await prisma.organization.delete({ where: { id: secondOrg.id } });
        await prisma.user.delete({ where: { id: secondAdmin.id } });
      }
    });
  },
);
