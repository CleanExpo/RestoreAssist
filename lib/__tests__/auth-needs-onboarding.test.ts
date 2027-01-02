/**
 * RA-1259 — JWT `needsOnboarding` must re-read the DB while the gate is
 * still closed. Middleware (`proxy.ts`) uses getToken(), so a stale
 * `true` claim bounces every /dashboard click back to
 * /onboarding/account-type even after POST /api/onboarding/account-type
 * has already persisted `needsOnboarding: false`.
 *
 * NextAuth only sets trigger="update" on an explicit session POST.
 * Routine session GETs (SessionProvider, getSession) call jwt() without
 * that trigger. If we only refresh when the claim is undefined, a
 * completed onboarding never unsticks the cookie.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  user: {
    findUnique: vi.fn(),
    update: vi.fn(),
  },
  securityEvent: {
    findFirst: vi.fn().mockResolvedValue(null),
  },
}));

vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));
vi.mock("bcryptjs", () => ({
  default: { compare: vi.fn().mockResolvedValue(true) },
}));
vi.mock("@next-auth/prisma-adapter", () => ({ PrismaAdapter: () => ({}) }));
vi.mock("next-auth/providers/google", () => ({ default: vi.fn(() => ({})) }));
vi.mock("next-auth/providers/apple", () => ({ default: vi.fn(() => ({})) }));
vi.mock("next-auth/providers/credentials", () => ({
  default: vi.fn(() => ({})),
}));
vi.mock("@/lib/auth/account-tokens", () => ({
  encryptAccountTokens: (a: unknown) => a,
}));
vi.mock("@/lib/auth/two-factor", () => ({
  verifyToken: vi.fn(),
  parseRecoveryCodes: vi.fn(() => []),
  serializeRecoveryCodes: vi.fn(),
  consumeRecoveryCode: vi.fn(),
  looksLikeRecoveryCode: vi.fn(() => false),
}));
vi.mock("@/lib/security-audit", () => ({
  logSecurityEvent: vi.fn(),
  getAccountLockoutStatus: vi.fn().mockResolvedValue({ locked: false }),
}));
vi.mock("@/lib/billing/constants", () => ({ TRIAL_DAYS: 14 }));

const seatLock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/billing/technician-seats", async (actual) => ({
  ...(await actual<typeof import("@/lib/billing/technician-seats")>()),
  isTrialSeatLocked: seatLock,
}));

import { authOptions } from "@/lib/auth";

async function invokeJwt(
  token: Record<string, unknown>,
  extras: {
    user?: Record<string, unknown>;
    trigger?: "signIn" | "update";
    account?: Record<string, unknown>;
  } = {},
) {
  const jwtCallback = authOptions.callbacks?.jwt;
  if (!jwtCallback) throw new Error("jwt callback not found on authOptions");
  return jwtCallback({
    token: token as never,
    user: extras.user as never,
    account: extras.account as never,
    trigger: extras.trigger,
  });
}

describe("RA-1259 — JWT needsOnboarding refresh while the gate is closed", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockPrisma.securityEvent.findFirst.mockResolvedValue(null);
    mockPrisma.user.findUnique.mockResolvedValue({
      needsOnboarding: false,
      role: "ADMIN",
      subscriptionStatus: "TRIAL",
      trialEndsAt: new Date(Date.now() + 86_400_000),
      lifetimeAccess: false,
      organization: null,
      organizationId: "org-a",
    });
  });

  function settledToken(overrides: Record<string, unknown> = {}) {
    return {
      sub: "u1",
      role: "ADMIN",
      subscriptionStatus: "TRIAL",
      setupCompletedAt: "2026-01-01T00:00:00.000Z",
      revocationCheckedAt: Math.floor(Date.now() / 1000),
      customExp: Math.floor(Date.now() / 1000) + 3600,
      ...overrides,
    };
  }

  describe("D-029 seat lock claim", () => {
    const technician = {
      role: "USER",
      organizationId: "org-a",
      organization: null,
      needsOnboarding: false,
    };

    it("locks and unlocks a technician on a routine read, without a new sign-in", async () => {
      mockPrisma.user.findUnique.mockResolvedValue(technician);
      seatLock.mockResolvedValue(true);
      const locked = await invokeJwt(settledToken({ role: "USER" }));
      expect((locked as { seatLocked?: boolean }).seatLocked).toBe(true);

      seatLock.mockResolvedValue(false);
      const paid = await invokeJwt(locked as Record<string, unknown>);
      expect((paid as { seatLocked?: boolean }).seatLocked).toBe(false);
    });

    it("one failed read does not leave a paid technician locked, or a closed trial open", async () => {
      mockPrisma.user.findUnique.mockResolvedValue(technician);
      for (const now of [false, true]) {
        seatLock.mockRejectedValueOnce(new Error("timed out")).mockResolvedValueOnce(now);
        const token = await invokeJwt(settledToken({ role: "USER", seatLocked: !now }));
        expect((token as { seatLocked?: boolean }).seatLocked).toBe(now);
      }
    });

    it("says the answer is unknown when the seats can't be read, until they can", async () => {
      for (const last of [undefined, true, false]) {
        mockPrisma.user.findUnique.mockResolvedValue(technician);
        seatLock.mockReset().mockRejectedValue(new Error("db down"));
        const unread = await invokeJwt(settledToken({ role: "USER", ...(last === undefined ? {} : { seatLocked: last }) }));
        expect(unread).toMatchObject({ seatUnknown: true });
        expect((unread as { seatLocked?: boolean }).seatLocked).toBe(last);

        seatLock.mockReset().mockResolvedValue(!last);
        const read = await invokeJwt(unread as Record<string, unknown>);
        expect((read as { seatLocked?: boolean }).seatLocked).toBe(!last);
        expect(read).not.toHaveProperty("seatUnknown");
      }
    });

    it("is unknown too when the technician can't be looked up", async () => {
      mockPrisma.user.findUnique.mockRejectedValue(new Error("db down"));
      expect(await invokeJwt(settledToken({ role: "USER", seatLocked: false }))).toMatchObject({ seatUnknown: true });
      expect(await invokeJwt(settledToken())).not.toHaveProperty("seatUnknown");
    });

    it("never locks an owner", async () => {
      seatLock.mockResolvedValue(true);
      const owner = await invokeJwt(settledToken());
      expect((owner as { seatLocked?: boolean }).seatLocked).toBe(false);
    });
  });

  it("clears a stale true claim on a routine session read after onboarding is saved", async () => {
    const token = await invokeJwt(
      settledToken({ needsOnboarding: true }),
    );

    expect(mockPrisma.user.findUnique).toHaveBeenCalled();
    expect((token as { needsOnboarding?: boolean }).needsOnboarding).toBe(
      false,
    );
  });

  it("only refreshes organisation scope when the onboarding gate is already open", async () => {
    const token = await invokeJwt(
      settledToken({ needsOnboarding: false }),
    );

    expect(mockPrisma.user.findUnique).toHaveBeenCalledExactlyOnceWith({
      where: { id: "u1" },
      select: { organizationId: true, organization: { select: { setupCompletedAt: true, ownerId: true } } },
    });
    expect((token as { needsOnboarding?: boolean }).needsOnboarding).toBe(
      false,
    );
  });

  it("refreshes a same-user organisation change on ordinary session reads", async () => {
    const first = await invokeJwt(settledToken({ needsOnboarding: false }));
    expect(first).toMatchObject({ organizationId: "org-a", organizationScopeVerified: true });
    mockPrisma.user.findUnique.mockResolvedValue({ organizationId: "org-b", organization: { setupCompletedAt: new Date("2026-02-01") } });
    const moved = await invokeJwt(first);
    expect(moved).toMatchObject({ organizationId: "org-b", organizationScopeVerified: true, setupCompletedAt: "2026-02-01T00:00:00.000Z" });
    const session = await authOptions.callbacks!.session!({ token: moved, session: { user: { organizationId: "client-forged" } } } as never);
    expect(session.user).toMatchObject({ id: "u1", organizationId: "org-b", organizationScopeVerified: true });
  });

  it("uses persisted scope on first mint and explicit updates, never client metadata", async () => {
    const first = await invokeJwt(settledToken(), { user: { id: "u1", role: "ADMIN", organizationId: "forged" }, trigger: "signIn" });
    expect(first.organizationId).toBe("org-a");
    mockPrisma.user.findUnique.mockResolvedValue({ organizationId: null, organization: null });
    const moved = await authOptions.callbacks!.jwt!({ token: first, trigger: "update", session: { organizationId: "forged-again" } } as never);
    expect(moved).toMatchObject({ organizationId: null, organizationScopeVerified: true, setupCompletedAt: null });
  });

  it("marks scope unverified during database failure without removing sign-in, then recovers", async () => {
    mockPrisma.user.findUnique.mockRejectedValue(new Error("synthetic database failure"));
    const unavailable = await invokeJwt(settledToken({ needsOnboarding: false, organizationId: "old-org" }));
    expect(unavailable).toMatchObject({ sub: "u1", organizationScopeVerified: false });
    const session = await authOptions.callbacks!.session!({ token: unavailable, session: { user: {} } } as never);
    expect(session.user).toMatchObject({ id: "u1", organizationScopeVerified: false });
    mockPrisma.user.findUnique.mockResolvedValue({ organizationId: "org-b", organization: null });
    expect(await invokeJwt(unavailable)).toMatchObject({ organizationId: "org-b", organizationScopeVerified: true });
  });

  it("does not report a deleted user's workspace as verified", async () => {
    mockPrisma.user.findUnique.mockResolvedValue(null);
    expect(await invokeJwt(settledToken({ needsOnboarding: false }))).toMatchObject({ organizationScopeVerified: false });
  });
});
