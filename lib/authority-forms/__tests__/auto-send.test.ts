/**
 * Founder ruling 17/12/2026: the authority form goes to the client
 * automatically when a job is created, once, only if the business switched it
 * on, with the business's rates only when it opted in.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const reportFindUnique = vi.fn();
const workspaceFindUnique = vi.fn();
const autoCreate = vi.fn();
const autoUpdateMany = vi.fn();
const templateFindFirst = vi.fn();
const instanceFindUnique = vi.fn();
const orgFindUnique = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    report: { findUnique: (...a: unknown[]) => reportFindUnique(...a) },
    workspace: { findUnique: (...a: unknown[]) => workspaceFindUnique(...a) },
    authorityAutoSend: {
      create: (...a: unknown[]) => autoCreate(...a),
      updateMany: (...a: unknown[]) => autoUpdateMany(...a),
    },
    authorityFormTemplate: { findFirst: (...a: unknown[]) => templateFindFirst(...a) },
    authorityFormInstance: { findUnique: (...a: unknown[]) => instanceFindUnique(...a) },
    organization: { findUnique: (...a: unknown[]) => orgFindUnique(...a) },
    invoice: { findFirst: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]) },
    estimate: { findFirst: vi.fn().mockResolvedValue(null) },
  },
}));

const createForm = vi.fn();
vi.mock("@/lib/authority-forms/create-instance", () => ({
  createAuthorityFormForReport: (...a: unknown[]) => createForm(...a),
}));
const issue = vi.fn();
vi.mock("@/lib/authority-forms/issue-signing-request", () => ({
  issueSigningRequest: (...a: unknown[]) => issue(...a),
}));
const buildRates = vi.fn();
vi.mock("@/lib/authority-forms/rates-summary", async (orig) => ({
  ...(await orig<typeof import("../rates-summary")>()),
  buildRatesSummary: (...a: unknown[]) => buildRates(...a),
}));
const recordEvent = vi.fn();
vi.mock("@/lib/jobs/comms-chain", () => ({
  recordCommsEvent: (...a: unknown[]) => recordEvent(...a),
}));
vi.mock("@/lib/notifications", () => ({ createNotification: vi.fn() }));

import { ensureAutoAuthorityForm } from "../auto-send";

const RULES_ON = {
  autoSendAuthorityForm: true,
  authorityFormIncludeRates: false,
  bookingRequiresSignedAuthority: true,
  bookingRequiresDeposit: false,
  bookingDepositMode: null,
  bookingDepositCents: null,
  bookingDepositPercent: null,
  bookingOverrideRole: "OWNER_OR_MANAGER",
  firstReportRelease: "NONE",
};

beforeEach(() => {
  vi.clearAllMocks();
  reportFindUnique.mockResolvedValue({
    id: "rep-1",
    userId: "u-owner",
    workspaceId: "ws-1",
    skipAutoAuthorityForm: false,
    user: { organizationId: "org-1" },
  });
  workspaceFindUnique.mockResolvedValue(RULES_ON);
  autoCreate.mockResolvedValue({});
  autoUpdateMany.mockResolvedValue({ count: 1 });
  templateFindFirst.mockResolvedValue({ id: "tpl-1", name: "Authority to Commence Work" });
  createForm.mockResolvedValue({ ok: true, instanceId: "inst-1", clientSignatureId: "sig-1" });
  instanceFindUnique.mockResolvedValue({
    id: "inst-1",
    status: "DRAFT",
    companyName: "Acme Restorations",
    clientName: "Sam",
    clientAddress: "1 Test St",
    template: { name: "Authority to Commence Work" },
  });
  orgFindUnique.mockResolvedValue({ country: "AU", aboutCopy: "We dry houses." });
  issue.mockResolvedValue({ ok: true, token: "t", subject: "s", html: "<p>sent</p>", to: "c@example.com" });
  buildRates.mockResolvedValue([{ label: "Call-out fee", amount: "$150.00 each" }]);
});

describe("ensureAutoAuthorityForm", () => {
  it("sends the introduction and form once, and records it on the chain", async () => {
    const out = await ensureAutoAuthorityForm("rep-1");
    expect(out).toEqual({ status: "SENT", instanceId: "inst-1" });
    expect(issue).toHaveBeenCalledTimes(1);
    expect(issue.mock.calls[0][0].extras.introduction).toBe("We dry houses.");
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "INTRO_AND_AUTHORITY_SENT", content: "<p>sent</p>" }),
    );
  });

  it("a second call for the same job sends nothing (the unique claim is taken)", async () => {
    autoCreate.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }));
    const out = await ensureAutoAuthorityForm("rep-1");
    expect(out).toEqual({ status: "ALREADY" });
    expect(createForm).not.toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
  });

  it("business switched it off: records SKIPPED and sends nothing", async () => {
    workspaceFindUnique.mockResolvedValue({ ...RULES_ON, autoSendAuthorityForm: false });
    const out = await ensureAutoAuthorityForm("rep-1");
    expect(out.status).toBe("SKIPPED");
    expect(autoCreate.mock.calls[0][0].data.status).toBe("SKIPPED");
    expect(issue).not.toHaveBeenCalled();
  });

  it("this job switched off: sends nothing", async () => {
    reportFindUnique.mockResolvedValue({
      id: "rep-1",
      userId: "u",
      workspaceId: "ws-1",
      skipAutoAuthorityForm: true,
      user: { organizationId: "org-1" },
    });
    expect((await ensureAutoAuthorityForm("rep-1")).status).toBe("SKIPPED");
    expect(issue).not.toHaveBeenCalled();
  });

  it("the office's own send goes out even when automatic sending is off", async () => {
    workspaceFindUnique.mockResolvedValue({ ...RULES_ON, autoSendAuthorityForm: false });
    expect((await ensureAutoAuthorityForm("rep-1", { force: true })).status).toBe("SENT");
  });

  it("rates are not attached unless the business opted in", async () => {
    await ensureAutoAuthorityForm("rep-1");
    expect(buildRates).not.toHaveBeenCalled();
    expect(createForm.mock.calls[0][0].ratesSummary).toBeNull();
    expect(issue.mock.calls[0][0].extras.rates).toBeNull();
  });

  it("rates are attached when the business opted in", async () => {
    workspaceFindUnique.mockResolvedValue({ ...RULES_ON, authorityFormIncludeRates: true });
    await ensureAutoAuthorityForm("rep-1");
    expect(buildRates).toHaveBeenCalledWith("org-1");
    expect(createForm.mock.calls[0][0].ratesSummary).toEqual([
      { label: "Call-out fee", amount: "$150.00 each" },
    ]);
    expect(issue.mock.calls[0][0].extras.rates).toEqual([
      { label: "Call-out fee", amount: "$150.00 each" },
    ]);
  });

  it("a deposit rule adds the deposit line to the email", async () => {
    workspaceFindUnique.mockResolvedValue({
      ...RULES_ON,
      bookingRequiresDeposit: true,
      bookingDepositMode: "FIXED",
      bookingDepositCents: 27500,
    });
    await ensureAutoAuthorityForm("rep-1");
    expect(issue.mock.calls[0][0].extras.depositLine).toMatch(/\$275\.00/);
  });

  it("a send that fails is recorded as FAILED, not SENT", async () => {
    issue.mockResolvedValue({ ok: false, status: 400, code: "VALIDATION", message: "Signatory has no email address" });
    const out = await ensureAutoAuthorityForm("rep-1");
    expect(out).toEqual({ status: "FAILED", reason: "Signatory has no email address" });
    expect(recordEvent).not.toHaveBeenCalled();
  });
});
