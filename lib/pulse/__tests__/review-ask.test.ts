import { beforeEach, describe, expect, it, vi } from "vitest";

const inspectionFindUnique = vi.fn();
const commsCreate = vi.fn();
const commsUpdate = vi.fn();
const sendPulseUpdateEmail = vi.fn();
const reportError = vi.fn();
const requireAddon = vi.fn();
const clientFindFirst = vi.fn(async (..._args: unknown[]) => null as { id: string } | null);
const orgFindMany = vi.fn(async () => [] as { id: string }[]);

vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: {
      findUnique: (...args: unknown[]) => inspectionFindUnique(...args),
    },
    client: {
      findFirst: (...args: unknown[]) => clientFindFirst(...args),
      findMany: async (...args: unknown[]) => {
        const row = await clientFindFirst(...args);
        return row ? [row] : [];
      },
    },
    user: { findMany: async () => [] },
    organization: {
      findMany: (...args: unknown[]) => orgFindMany(...args),
      findUnique: async () => null,
    },
    pulseOrgAddressOptOut: {
      findUnique: async () => null,
      findFirst: async () => null,
      upsert: async () => ({}),
    },
    clientCommsLog: {
      create: (...args: unknown[]) => commsCreate(...args),
      update: (...args: unknown[]) => commsUpdate(...args),
    },
  },
}));

vi.mock("@/lib/entitlements", () => ({
  requireAddonForResource: (...args: unknown[]) => requireAddon(...args),
}));

// Keep the real templates (and escapeHtml) — only stub the network sender.
vi.mock("@/lib/email", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/email")>();
  return {
    ...actual,
    sendPulseUpdateEmail: (...args: unknown[]) => sendPulseUpdateEmail(...args),
  };
});

vi.mock("@/lib/observability", () => ({
  reportError: (...args: unknown[]) => reportError(...args),
}));

vi.mock("@/lib/organization-credits", () => ({
  getResourceTenant: vi.fn(async () => ({
    ownerId: "user_1",
    organizationId: "org_sent",
  })),
}));

import { getResourceTenant } from "@/lib/organization-credits";
import { dispatchReviewAskNotification } from "../review-ask";

interface JobOverrides {
  pulseEnabled?: boolean;
  clientEmail?: string;
  pulseOptOut?: boolean;
  googleReviewUrl?: string | null;
  orgName?: string | null;
  tradingName?: string | null;
}

const JOB_CREATED_AT = new Date("2026-06-01T00:00:00Z");

function jobFixture(opts: JobOverrides = {}) {
  return {
    id: "insp_1",
    userId: "user_1",
    createdAt: JOB_CREATED_AT,
    inspectionNumber: "NIR-2026-07-0001",
    pulseEnabled: opts.pulseEnabled ?? true,
    report: {
      client: {
        id: "client_1",
        email: opts.clientEmail ?? "home@owner.test",
        pulseOptOut: opts.pulseOptOut ?? false,
      },
    },
    workspace: {
      name: "Acme Restoration",
      owner: {
        organization: {
          name: opts.orgName ?? "Acme Restoration Pty Ltd",
          tradingName: opts.tradingName ?? null,
          googleReviewUrl:
            opts.googleReviewUrl === undefined
              ? "https://g.page/r/acme-restoration/review"
              : opts.googleReviewUrl,
        },
      },
    },
  };
}

let commsSeq = 0;
let seenKeys: Set<string>;

beforeEach(() => {
  process.env.PORTAL_SECRET = "test-secret";
  vi.clearAllMocks();
  orgFindMany.mockResolvedValue([]);
  clientFindFirst.mockReset();
  clientFindFirst.mockResolvedValue(null);
  vi.mocked(getResourceTenant).mockReset();
  vi.mocked(getResourceTenant).mockResolvedValue({
    ownerId: "user_1",
    organizationId: "org_sent",
  });
  commsSeq = 0;
  seenKeys = new Set();
  // Simulate the DB unique constraint on idempotencyKey.
  commsCreate.mockImplementation(async ({ data }: { data: any }) => {
    if (seenKeys.has(data.idempotencyKey)) {
      const e: Error & { code?: string } = new Error("Unique constraint");
      e.code = "P2002";
      throw e;
    }
    seenKeys.add(data.idempotencyKey);
    commsSeq += 1;
    return { id: `log_${commsSeq}`, ...data };
  });
  commsUpdate.mockResolvedValue({});
  sendPulseUpdateEmail.mockResolvedValue("mailtrap_msg_1");
  requireAddon.mockResolvedValue({ allowed: true, sku: "CLIENT_COMMS", workspaceId: "ws_1" });
  process.env.MAILTRAP_API_KEY = "mt_test";
  process.env.SENDER_EMAIL = "updates@restoreassist.app";
  process.env.NEXT_PUBLIC_APP_URL = "https://app.example.com";
  process.env.PORTAL_SECRET = "test-portal-secret";
});

function sentCreateCall() {
  return commsCreate.mock.calls
    .map((c) => c[0].data)
    .find((d: any) => d.status === "PENDING");
}

describe("dispatchReviewAskNotification — sends", () => {
  it("sends the review-ask on job close and logs a SENT row", async () => {
    inspectionFindUnique.mockResolvedValue(jobFixture());

    const result = await dispatchReviewAskNotification("insp_1");

    expect(result.status).toBe("SENT");
    expect(sendPulseUpdateEmail).toHaveBeenCalledTimes(1);
    const sent = sentCreateCall();
    expect(sent.templateKey).toBe("pulse-review-ask");
    expect(sent.eventType).toBe("REVIEW_ASK");
    expect(sent.recipient).toBe("home@owner.test");
    expect(sent.recipientClientId).toBe("client_1");
    expect(sent.idempotencyKey).toBe("reviewask:insp_1");
    expect(commsUpdate).toHaveBeenCalledWith({
      where: { id: "log_1" },
      data: { status: "SENT", providerMessageId: "mailtrap_msg_1" },
    });
    const arg = sendPulseUpdateEmail.mock.calls[0][0];
    expect(arg.html).toContain("https://g.page/r/acme-restoration/review");
  });
});

describe("dispatchReviewAskNotification — suppressions", () => {
  it("suppresses with TOGGLE_OFF when the per-job toggle is off (no send)", async () => {
    inspectionFindUnique.mockResolvedValue(
      jobFixture({ pulseEnabled: false }),
    );

    const result = await dispatchReviewAskNotification("insp_1");

    expect(result).toMatchObject({ status: "SUPPRESSED", reason: "TOGGLE_OFF" });
    expect(sendPulseUpdateEmail).not.toHaveBeenCalled();
  });

  it("suppresses with OPT_OUT when the homeowner opted out (no send)", async () => {
    inspectionFindUnique.mockResolvedValue(jobFixture({ pulseOptOut: true }));

    const result = await dispatchReviewAskNotification("insp_1");

    expect(result).toMatchObject({ status: "SUPPRESSED", reason: "OPT_OUT" });
    expect(sendPulseUpdateEmail).not.toHaveBeenCalled();
  });

  it("never sends a review-ask to the legacy signup sample", async () => {
    inspectionFindUnique.mockResolvedValue(
      jobFixture({ clientEmail: "sample.client@example.com.au" }),
    );

    const result = await dispatchReviewAskNotification("insp_1");

    expect(result).toMatchObject({
      status: "SUPPRESSED",
      reason: "DEMO_RECIPIENT",
    });
    expect(sendPulseUpdateEmail).not.toHaveBeenCalled();
  });

  it("does not send when a self-tenant owner owns more than one organisation", async () => {
    vi.mocked(getResourceTenant).mockResolvedValue({
      ownerId: "user_1",
      organizationId: null,
    });
    orgFindMany.mockResolvedValue([{ id: "org_old" }, { id: "org_new" }]);
    inspectionFindUnique.mockResolvedValue(jobFixture());

    const result = await dispatchReviewAskNotification("insp_1");

    expect(result).toMatchObject({
      status: "SUPPRESSED",
      reason: "UNPROVEN_SCOPE",
    });
    expect(sendPulseUpdateEmail).not.toHaveBeenCalled();
    expect(orgFindMany).toHaveBeenCalled();
  });

  it("does not send when the job tenant is unproven (resolver returns null)", async () => {
    vi.mocked(getResourceTenant).mockResolvedValue(null);
    inspectionFindUnique.mockResolvedValue(jobFixture());

    const result = await dispatchReviewAskNotification("insp_1");

    expect(result).toMatchObject({
      status: "SUPPRESSED",
      reason: "UNPROVEN_SCOPE",
    });
    expect(sendPulseUpdateEmail).not.toHaveBeenCalled();
  });

  it("does not send when the job tenant lookup throws", async () => {
    vi.mocked(getResourceTenant).mockRejectedValueOnce(new Error("tenant lookup failed"));
    inspectionFindUnique.mockResolvedValue(jobFixture());

    const result = await dispatchReviewAskNotification("insp_1");

    expect(result).toMatchObject({
      status: "SUPPRESSED",
      reason: "UNPROVEN_SCOPE",
    });
    expect(sendPulseUpdateEmail).not.toHaveBeenCalled();
  });

  it("suppresses with NO_RECIPIENT when the client has no email", async () => {
    inspectionFindUnique.mockResolvedValue(jobFixture({ clientEmail: "" }));

    const result = await dispatchReviewAskNotification("insp_1");

    expect(result).toMatchObject({
      status: "SUPPRESSED",
      reason: "NO_RECIPIENT",
    });
    expect(sendPulseUpdateEmail).not.toHaveBeenCalled();
  });

  it("suppresses with NO_URL when no Google review link is configured", async () => {
    inspectionFindUnique.mockResolvedValue(
      jobFixture({ googleReviewUrl: null }),
    );

    const result = await dispatchReviewAskNotification("insp_1");

    expect(result).toMatchObject({ status: "SUPPRESSED", reason: "NO_URL" });
    expect(sendPulseUpdateEmail).not.toHaveBeenCalled();
  });

  it("fails closed with MISSING_ENV and reports connector health when Mailtrap env is unset", async () => {
    delete process.env.SENDER_EMAIL;
    inspectionFindUnique.mockResolvedValue(jobFixture());

    const result = await dispatchReviewAskNotification("insp_1");

    expect(result).toMatchObject({ status: "SUPPRESSED", reason: "MISSING_ENV" });
    expect(sendPulseUpdateEmail).not.toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(reportError.mock.calls[0][1]).toMatchObject({ connector: "mailtrap" });
  });

  it.each([undefined, "", "/relative", "http://app.example.com"])(
    "fails closed with MISSING_ENV when the app URL is %s",
    async (value) => {
      if (value === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
      else process.env.NEXT_PUBLIC_APP_URL = value;
      inspectionFindUnique.mockResolvedValue(jobFixture());

      const result = await dispatchReviewAskNotification("insp_1");

      expect(result).toMatchObject({ status: "SUPPRESSED", reason: "MISSING_ENV" });
      expect(sendPulseUpdateEmail).not.toHaveBeenCalled();
    },
  );

  it("suppresses the second close / re-close of the same job as a duplicate (idempotent)", async () => {
    inspectionFindUnique.mockResolvedValue(jobFixture());

    const first = await dispatchReviewAskNotification("insp_1");
    const second = await dispatchReviewAskNotification("insp_1");

    expect(first.status).toBe("SENT");
    expect(second).toMatchObject({ status: "SUPPRESSED", reason: "DUPLICATE" });
    // Exactly one email despite two close/dispatch attempts.
    expect(sendPulseUpdateEmail).toHaveBeenCalledTimes(1);
  });

  it("records SEND_FAILED and reports when the provider send throws", async () => {
    inspectionFindUnique.mockResolvedValue(jobFixture());
    sendPulseUpdateEmail.mockRejectedValueOnce(new Error("resend down"));

    const result = await dispatchReviewAskNotification("insp_1");

    expect(result).toMatchObject({ status: "SUPPRESSED", reason: "SEND_FAILED" });
    expect(reportError).toHaveBeenCalled();
    expect(commsUpdate).toHaveBeenCalledWith({
      where: { id: "log_1" },
      data: { status: "SUPPRESSED", suppressionReason: "SEND_FAILED" },
    });
  });
});

describe("dispatchReviewAskNotification — CLIENT_COMMS entitlement gate (RA-6954)", () => {
  it("suppresses with NOT_ENTITLED when the workspace lacks the CLIENT_COMMS add-on (no send)", async () => {
    inspectionFindUnique.mockResolvedValue(jobFixture());
    requireAddon.mockResolvedValue({
      allowed: false,
      reason: "NOT_ENTITLED",
      sku: "CLIENT_COMMS",
      response: new Response(null, { status: 402 }),
    });

    const result = await dispatchReviewAskNotification("insp_1");

    expect(result).toMatchObject({ status: "SUPPRESSED", reason: "NOT_ENTITLED" });
    expect(sendPulseUpdateEmail).not.toHaveBeenCalled();
    expect(requireAddon).toHaveBeenCalledWith(
      "user_1",
      JOB_CREATED_AT,
      "CLIENT_COMMS",
    );
  });

  it("sends once the workspace is entitled to CLIENT_COMMS", async () => {
    inspectionFindUnique.mockResolvedValue(jobFixture());
    requireAddon.mockResolvedValue({
      allowed: true,
      sku: "CLIENT_COMMS",
      workspaceId: "ws_1",
    });

    const result = await dispatchReviewAskNotification("insp_1");

    expect(result.status).toBe("SENT");
    expect(sendPulseUpdateEmail).toHaveBeenCalledTimes(1);
  });

describe("dispatchReviewAskNotification — reservation and opt-out", () => {
  it("holds the row as PENDING until the provider accepts", async () => {
    await dispatchReviewAskNotification("insp_1");
    expect(sentCreateCall()).toMatchObject({ status: "PENDING" });
    expect(commsUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SENT" }),
      }),
    );
  });

  it("suppresses when another record with the address opted out", async () => {
    clientFindFirst.mockResolvedValueOnce({ id: "client_dup" });
    const result = await dispatchReviewAskNotification("insp_1");
    expect(result).toMatchObject({ status: "SUPPRESSED", reason: "OPT_OUT" });
    expect(sendPulseUpdateEmail).not.toHaveBeenCalled();
  });

  it("reports SENT when only the log write afterwards fails", async () => {
    commsUpdate.mockRejectedValueOnce(new Error("db blip"));
    const result = await dispatchReviewAskNotification("insp_1");
    expect(result.status).toBe("SENT");
    expect(reportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ stage: "pulse:log-update" }),
    );
  });
});
});
