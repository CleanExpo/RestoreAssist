/**
 * RA-8805: both signing routes, with the REAL permission module.
 *
 * The older route tests replace the permission module with a stub that
 * always says yes, which is how "no role can sign after the step" went
 * unseen. Nothing under lib/progress is stubbed here.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/csrf", () => ({ validateCsrf: vi.fn(() => null) }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: vi.fn(async () => null),
  getClientIp: vi.fn(() => "127.0.0.1"),
}));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: vi.fn(
    async (
      req: Request,
      _userId: string,
      fn: (raw: string) => Promise<Response>,
    ) => fn(await req.text()),
  ),
}));
vi.mock("@/lib/telemetry/progress", () => ({
  recordAttestationCaptured: vi.fn(),
}));
vi.mock("@/lib/observability", () => ({ reportError: vi.fn() }));
vi.mock("../_authority", () => ({ resolveProgressAuthority: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    claimProgress: { findUnique: vi.fn() },
    progressTransition: { findUnique: vi.fn() },
    attestationConsentToken: { findUnique: vi.fn(), create: vi.fn() },
    $transaction: vi.fn(async (cb: (tx: unknown) => unknown) =>
      cb({
        attestationConsentToken: {
          updateMany: vi.fn(async () => ({ count: 1 })),
        },
        progressAttestation: {
          create: vi.fn(async () => ({
            id: "att_1",
            attestationType: "TECHNICIAN_SIGN_OFF",
            attestedAt: new Date("2026-12-02T00:00:00Z"),
            integrityHash: "h",
          })),
        },
      }),
    ),
  },
}));

import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { resolveProgressAuthority } from "../_authority";
import { POST as attest } from "../attest/route";
import { POST as preAttest } from "../pre-attest/route";

const session = getServerSession as unknown as ReturnType<typeof vi.fn>;
const authority = resolveProgressAuthority as unknown as ReturnType<
  typeof vi.fn
>;
const p = prisma as unknown as {
  claimProgress: { findUnique: ReturnType<typeof vi.fn> };
  progressTransition: { findUnique: ReturnType<typeof vi.fn> };
  attestationConsentToken: {
    findUnique: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
  };
  $transaction: ReturnType<typeof vi.fn>;
};

const REPORT = "rep_1";
const CLAIM = "cp_1";
// 1x1 transparent PNG.
const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function asRole(role: string) {
  authority.mockResolvedValue({
    ok: true,
    role,
    user: { email: "signer@example.test", name: "Signer" },
  });
}

function stepRow(over: Record<string, unknown> = {}) {
  return {
    claimProgressId: CLAIM,
    fromState: "STABILISATION_ACTIVE",
    transitionKey: "attest_stabilisation",
    ...over,
  };
}

function post(path: string, body: unknown) {
  return new NextRequest(`http://localhost/api/progress/${REPORT}/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "vitest" },
    body: JSON.stringify(body),
  });
}
const params = { params: Promise.resolve({ reportId: REPORT }) };

const preBody = (transitionId?: string) => ({
  attestationType: "TECHNICIAN_SIGN_OFF",
  contentSummary: "I attest that stabilisation is complete.",
  consentAcknowledged: true,
  ...(transitionId ? { transitionId } : {}),
});
const attestBody = (transitionId?: string) => ({
  attestationType: "TECHNICIAN_SIGN_OFF",
  consentToken: "ct_12345678",
  signatureDataUrl: PNG,
  ...(transitionId ? { transitionId } : {}),
});

beforeEach(() => {
  vi.clearAllMocks();
  session.mockResolvedValue({ user: { id: "u_1", name: "Signer" } });
  // The claim has ALREADY moved on: this is the stage after the step.
  p.claimProgress.findUnique.mockResolvedValue({
    id: CLAIM,
    currentState: "STABILISATION_COMPLETE",
  });
  p.progressTransition.findUnique.mockResolvedValue(stepRow());
  p.attestationConsentToken.create.mockResolvedValue({
    id: "ct_12345678",
    expiresAt: new Date(Date.now() + 60_000),
  });
  p.attestationConsentToken.findUnique.mockResolvedValue({
    id: "ct_12345678",
    userId: "u_1",
    reportId: REPORT,
    attestationType: "TECHNICIAN_SIGN_OFF",
    consumedAt: null,
    expiresAt: new Date(Date.now() + 60_000),
    contentHash: "ch",
  });
});

describe("pre-attest: who may get a consent token (RA-8805)", () => {
  it.each(["TECHNICIAN", "MANAGER", "ADMIN"])(
    "%s who may perform the step gets a token after the claim moved on",
    async (role) => {
      asRole(role);
      const res = await preAttest(post("pre-attest", preBody("t_1")), params);
      expect(res.status).toBe(200);
      expect((await res.json()).consentToken).toBe("ct_12345678");
    },
  );

  it("a junior technician gets 403 and no token is made", async () => {
    asRole("TECHNICIAN_JUNIOR");
    const res = await preAttest(post("pre-attest", preBody("t_1")), params);
    expect(res.status).toBe(403);
    expect(p.attestationConsentToken.create).not.toHaveBeenCalled();
  });

  it("a role that may not perform the step gets 403", async () => {
    asRole("TECHNICIAN");
    p.progressTransition.findUnique.mockResolvedValue(
      stepRow({ fromState: "SCOPE_DRAFT", transitionKey: "approve_scope" }),
    );
    const res = await preAttest(post("pre-attest", preBody("t_2")), params);
    expect(res.status).toBe(403);
    expect(p.attestationConsentToken.create).not.toHaveBeenCalled();
  });

  it("a step of another claim gets 400", async () => {
    asRole("ADMIN");
    p.progressTransition.findUnique.mockResolvedValue(
      stepRow({ claimProgressId: "cp_other" }),
    );
    const res = await preAttest(post("pre-attest", preBody("t_x")), params);
    expect(res.status).toBe(400);
    expect(p.attestationConsentToken.create).not.toHaveBeenCalled();
  });

  it("with no step id the stage rule still applies: 403 after the step", async () => {
    asRole("ADMIN");
    const res = await preAttest(post("pre-attest", preBody()), params);
    expect(res.status).toBe(403);
    expect(p.progressTransition.findUnique).not.toHaveBeenCalled();
  });

  it("an empty step id is a wrong id: 400 and no token", async () => {
    asRole("MANAGER");
    p.claimProgress.findUnique.mockResolvedValue({
      id: CLAIM,
      currentState: "DRYING_ACTIVE",
    });
    p.progressTransition.findUnique.mockResolvedValue(null);
    const body = { ...preBody(), transitionId: "" };
    const res = await preAttest(post("pre-attest", body), params);
    expect(res.status).toBe(400);
    expect(p.attestationConsentToken.create).not.toHaveBeenCalled();
  });

  it("a step id that is not a string gets 400", async () => {
    asRole("ADMIN");
    const res = await preAttest(
      post("pre-attest", { ...preBody(), transitionId: 42 }),
      params,
    );
    expect(res.status).toBe(400);
  });
});

describe("attest: who may save a signature (RA-8805)", () => {
  it.each(["TECHNICIAN", "MANAGER", "ADMIN"])(
    "%s who may perform the step saves a signature after the claim moved on",
    async (role) => {
      asRole(role);
      const res = await attest(post("attest", attestBody("t_1")), params);
      expect(res.status).toBe(200);
      expect((await res.json()).data.id).toBe("att_1");
    },
  );

  it("a junior technician gets 403 and nothing is written", async () => {
    asRole("TECHNICIAN_JUNIOR");
    const res = await attest(post("attest", attestBody("t_1")), params);
    expect(res.status).toBe(403);
    expect(p.$transaction).not.toHaveBeenCalled();
  });

  it("a role that may not perform the step gets 403", async () => {
    asRole("TECHNICIAN");
    p.progressTransition.findUnique.mockResolvedValue(
      stepRow({ fromState: "SCOPE_DRAFT", transitionKey: "approve_scope" }),
    );
    const res = await attest(post("attest", attestBody("t_2")), params);
    expect(res.status).toBe(403);
    expect(p.$transaction).not.toHaveBeenCalled();
  });

  it("a step of another claim gets 400 with the old message", async () => {
    asRole("ADMIN");
    p.progressTransition.findUnique.mockResolvedValue(
      stepRow({ claimProgressId: "cp_other" }),
    );
    const res = await attest(post("attest", attestBody("t_x")), params);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(
      "transitionId does not belong to this claim",
    );
    expect(p.$transaction).not.toHaveBeenCalled();
  });

  it("an empty step id is a wrong id: 400 and nothing is written", async () => {
    asRole("MANAGER");
    p.claimProgress.findUnique.mockResolvedValue({
      id: CLAIM,
      currentState: "DRYING_ACTIVE",
    });
    p.progressTransition.findUnique.mockResolvedValue(null);
    const body = { ...attestBody(), transitionId: "" };
    const res = await attest(post("attest", body), params);
    expect(res.status).toBe(400);
    expect(p.$transaction).not.toHaveBeenCalled();
  });

  it("a step that cannot be read gets a plain 500 and nothing is written", async () => {
    asRole("ADMIN");
    p.progressTransition.findUnique.mockRejectedValue(new Error("db down"));
    const res = await attest(post("attest", attestBody("t_1")), params);
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("db down");
    expect(p.$transaction).not.toHaveBeenCalled();
  });

  it("a step id that is not a string gets 400 and no step is read", async () => {
    asRole("ADMIN");
    const res = await attest(
      post("attest", { ...attestBody(), transitionId: 42 }),
      params,
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("transitionId must be a string");
    expect(p.progressTransition.findUnique).not.toHaveBeenCalled();
    expect(p.$transaction).not.toHaveBeenCalled();
  });

  it("with no step id the stage rule still applies: 403 after the step", async () => {
    asRole("ADMIN");
    const res = await attest(post("attest", attestBody()), params);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe(
      "Role ADMIN cannot attest in state STABILISATION_COMPLETE",
    );
  });
});
