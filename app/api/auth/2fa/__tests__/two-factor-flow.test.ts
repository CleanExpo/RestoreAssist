/**
 * RA-8776 - the real two-factor routes and the real authorize() on one row.
 *
 * The fault these tests exist for lived between the routes: each was right on
 * its own, and set up broke sign-in. Only session, rate limiter, database and
 * event writer are stand-ins. The stand-in honours every `where` field, so a
 * conditional write really is conditional. Keys, codes and passwords are made
 * at run time.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import * as OTPAuth from "otpauth";

interface Row {
  [field: string]: unknown;
}
const h = vi.hoisted(() => ({
  row: {} as Record<string, unknown>,
  events: [] as Record<string, any>[],
  limits: [] as Record<string, unknown>[],
  limited: null as unknown,
  beforeWrite: null as null | (() => void),
  gone: false,
  /**
   * Plain values must be equal; `{ not: x }` must differ; `AND` must all hold.
   * Any other shape throws, so a `where` the stand-in cannot honour fails the
   * test instead of passing it.
   */
  matches(where: Record<string, unknown>): boolean {
    return Object.entries(where).every(([k, v]) => {
      if (k === "AND") {
        return (v as Record<string, unknown>[]).every((w) => this.matches(w));
      }
      if (v !== null && typeof v === "object") {
        const ops = Object.keys(v);
        if (ops.length !== 1 || ops[0] !== "not") {
          throw new Error(`stand-in cannot honour where.${k}: ${JSON.stringify(v)}`);
        }
        return this.row[k] !== (v as { not: unknown }).not;
      }
      return v === this.row[k];
    });
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: async () => (h.gone ? null : { ...h.row }),
      update: async ({ data }: { data: Row }) => Object.assign(h.row, data),
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        h.beforeWrite?.();
        h.beforeWrite = null;
        if (h.gone || !h.matches(where)) {
          return { count: 0 };
        }
        Object.assign(h.row, data);
        return { count: 1 };
      },
    },
  },
}));
vi.mock("next-auth", () => ({
  getServerSession: async () => ({ user: { id: "u1" } }),
}));
vi.mock("@next-auth/prisma-adapter", () => ({ PrismaAdapter: () => ({}) }));
vi.mock("next-auth/providers/google", () => ({ default: () => ({}) }));
vi.mock("next-auth/providers/apple", () => ({ default: () => ({}) }));
vi.mock("next-auth/providers/credentials", () => ({
  default: (c: unknown) => c,
}));
vi.mock("@/lib/auth/account-tokens", () => ({
  encryptAccountTokens: (a: unknown) => a,
}));
vi.mock("@/lib/security-audit", () => ({
  logSecurityEvent: async (e: Record<string, unknown>) => void h.events.push(e),
  getAccountLockoutStatus: async () => ({ locked: false }),
  extractRequestContext: () => ({ ipAddress: "unknown", userAgent: "unknown" }),
}));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: async (_req: unknown, opts: Record<string, unknown>) => {
    h.limits.push(opts);
    return h.limited;
  },
}));
vi.mock("@/lib/csrf", () => ({ validateCsrf: () => null }));

import { NextRequest, NextResponse } from "next/server";
import { authOptions } from "@/lib/auth";
import { encryptTotpSecret } from "@/lib/auth/totp-secret";
import {
  generateRecoveryCodes,
  serializeRecoveryCodes,
} from "@/lib/auth/two-factor";
import {
  PENDING_TTL_MS,
  sealPendingSecret,
} from "@/lib/auth/two-factor-pending";
import { POST as setup } from "../setup/route";
import { POST as enable } from "../enable/route";
import { POST as disable } from "../disable/route";
import { POST as newCodes } from "../recovery-codes/route";
import { GET as status } from "../status/route";

process.env.CREDENTIAL_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");

const PASSWORD = crypto.randomBytes(12).toString("hex");
const PASSWORD_HASH = bcrypt.hashSync(PASSWORD, 4);
const makeKey = () => new OTPAuth.Secret({ size: 20 }).base32;
const codeFor = (key: string) =>
  new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(key) }).generate();
/** Six digits that this key does not accept now. */
const wrongCodeFor = (key: string) =>
  new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(key) }).generate({
    timestamp: Date.now() + 10 * 60 * 1000,
  });

const { authorize } = (authOptions.providers as any[]).find(
  (p) => typeof p.authorize === "function",
);
async function signIn(totp: string): Promise<string> {
  try {
    const user = await authorize({
      email: "a@example.com",
      password: PASSWORD,
      totp,
    });
    return user ? "IN" : "null";
  } catch (err) {
    return (err as Error).message;
  }
}

type Route = (req: NextRequest) => Promise<Response>;
async function call(route: Route, body: unknown = {}) {
  const res = await route(
    new NextRequest("http://localhost/api/auth/2fa/x", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, json: await res.json(), headers: res.headers };
}

let key = "";
let recovery: { plain: string[]; hashed: string[] };

function turnOn(extra: Row = {}) {
  Object.assign(h.row, {
    twoFactorEnabled: true,
    twoFactorSecret: encryptTotpSecret(key),
    twoFactorRecoveryCodes: serializeRecoveryCodes(recovery.hashed),
    ...extra,
  });
}

beforeEach(async () => {
  key = makeKey();
  recovery ??= await generateRecoveryCodes();
  h.events.length = 0;
  h.limits.length = 0;
  h.limited = null;
  h.beforeWrite = null;
  h.gone = false;
  h.row = {
    id: "u1",
    email: "a@example.com",
    name: "A",
    image: null,
    role: "ADMIN",
    password: PASSWORD_HASH,
    twoFactorEnabled: false,
    twoFactorSecret: null,
    twoFactorEnabledAt: null,
    twoFactorRecoveryCodes: null,
  };
});
afterEach(() => vi.useRealTimers());

const types = () => h.events.map((e) => e.eventType);

describe("set up, turn on, sign in", () => {
  it("setup then enable then sign in, on one row", async () => {
    const started = await call(setup);
    const done = await call(enable, {
      code: codeFor(started.json.manualEntryKey),
      pending: started.json.pending,
    });

    expect(done.status).toBe(200);
    expect(done.json.recoveryCodes).toHaveLength(10);
    expect(done.headers.get("Cache-Control")).toBe("no-store");
    expect(started.headers.get("Cache-Control")).toBe("no-store");
    expect(h.row.twoFactorSecret).not.toContain(started.json.manualEntryKey);
    expect(await signIn("")).toBe("2FA_REQUIRED");
    expect(await signIn(codeFor(started.json.manualEntryKey))).toBe("IN");
    expect(await signIn(codeFor(makeKey()))).toBe("2FA_INVALID");
    expect(await signIn(done.json.recoveryCodes[3])).toBe("IN");
    expect(await signIn(done.json.recoveryCodes[3])).toBe("2FA_INVALID");
  });

  it.each([["off"], ["on"]])(
    "setup leaves the row byte-identical when two-factor is %s",
    async (state) => {
      if (state === "on") turnOn();
      const before = JSON.stringify(h.row);
      const res = await call(setup);
      expect(res.status).toBe(state === "on" ? 409 : 200);
      expect(JSON.stringify(h.row)).toBe(before);
    },
  );

  it("a refused setup returns no key, and the person's own code still signs in", async () => {
    turnOn();
    const res = await call(setup);
    expect(res.json.manualEntryKey).toBeUndefined();
    expect(res.json.pending).toBeUndefined();
    expect(await signIn(codeFor(key))).toBe("IN");
  });

  it("enable refuses with 409 when two-factor is on, and keeps the key and codes", async () => {
    turnOn();
    const other = makeKey();
    const before = JSON.stringify(h.row);
    const res = await call(enable, {
      code: codeFor(other),
      pending: sealPendingSecret("u1", other),
    });
    expect(res.status).toBe(409);
    expect(JSON.stringify(h.row)).toBe(before);
    expect(await signIn(codeFor(other))).toBe("2FA_INVALID");
  });

  it("enable says it is already on before it looks at the key or the code", async () => {
    turnOn();
    const res = await call(enable, { code: wrongCodeFor(key) });
    expect(res.status).toBe(409);
    expect(h.events[0].details.reason).toBe("already_on");
  });

  it("of two enables at once, one wins and its key is the one that signs in", async () => {
    const other = makeKey();
    // The rival lands between this request's read and its write.
    h.beforeWrite = () => turnOn();
    const res = await call(enable, {
      code: codeFor(other),
      pending: sealPendingSecret("u1", other),
    });
    expect(res.status).toBe(409);
    expect(res.json.recoveryCodes).toBeUndefined();
    expect(await signIn(codeFor(key))).toBe("IN");
    expect(await signIn(codeFor(other))).toBe("2FA_INVALID");
    expect(types()).not.toContain("TWO_FACTOR_ENABLED");
  });

  it.each([
    ["belongs to another user", (k: string) => sealPendingSecret("u2", k)],
    ["is missing", () => undefined],
    [
      "was changed",
      (k: string) => {
        const sealed = sealPendingSecret("u1", k);
        const last = sealed.slice(-1);
        return sealed.slice(0, -1) + (last === "0" ? "1" : "0");
      },
    ],
  ])("enable refuses a pending value that %s", async (_what, make) => {
    const before = JSON.stringify(h.row);
    const res = await call(enable, { code: codeFor(key), pending: make(key) });
    expect(res.status).toBe(400);
    expect(JSON.stringify(h.row)).toBe(before);
    expect(types()).toEqual(["TWO_FACTOR_REFUSED"]);
  });

  it("enable refuses a pending value that has expired, with a code valid now", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const sealed = sealPendingSecret("u1", key);
    vi.setSystemTime(Date.now() + PENDING_TTL_MS);
    const res = await call(enable, { code: codeFor(key), pending: sealed });
    expect(res.status).toBe(400);
    expect(res.json.error.message).toMatch(/expired/);
    expect(h.row.twoFactorEnabled).toBe(false);
  });

  it("the ten minutes run out: one millisecond earlier it is accepted", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const sealed = sealPendingSecret("u1", key);
    vi.setSystemTime(Date.now() + PENDING_TTL_MS - 1);
    const res = await call(enable, { code: codeFor(key), pending: sealed });
    expect(res.status).toBe(200);
  });

  it("enable refuses a body that is JSON null", async () => {
    expect((await call(enable, null)).status).toBe(400);
  });
});

describe.each([
  ["setup", setup, "2fa-setup"],
  ["enable", enable, "2fa-enable"],
  ["disable", disable, "2fa-disable"],
  ["recovery-codes", newCodes, "2fa-disable"],
] as const)("rate limit on %s", (_name, route, prefix) => {
  it("is per user, fails closed, and stops the request", async () => {
    turnOn();
    const before = JSON.stringify(h.row);
    h.limited = NextResponse.json({}, { status: 429 });
    const res = await call(route, { currentPassword: PASSWORD });
    expect(res.status).toBe(429);
    expect(JSON.stringify(h.row)).toBe(before);
    expect(h.limits).toEqual([
      expect.objectContaining({
        key: "u1",
        prefix,
        failClosedOnUpstashError: true,
      }),
    ]);
  });
});

describe.each([
  ["disable", disable, "TWO_FACTOR_DISABLED"],
  ["recovery-codes", newCodes, "TWO_FACTOR_RECOVERY_CODES_REPLACED"],
] as const)("proof on %s", (_name, route, doneEvent) => {
  const noPassword = { password: null };

  it.each([
    ["the password", {}, () => ({ currentPassword: PASSWORD })],
    [
      "a current code, with no password set",
      noPassword,
      () => ({ code: codeFor(key) }),
    ],
    [
      "a recovery code, with no password set",
      noPassword,
      () => ({ code: recovery.plain[7].toLowerCase() }),
    ],
  ])("accepts %s", async (_what, extra, body) => {
    turnOn(extra);
    const before = h.row.twoFactorRecoveryCodes;
    const res = await call(route, body());
    expect(res.status).toBe(200);
    expect(h.row.twoFactorRecoveryCodes).not.toBe(before);
    expect(types()).toEqual([doneEvent]);
  });

  it.each([
    ["a wrong password", {}, () => ({ currentPassword: makeKey() })],
    [
      "a current code from a person who has a password",
      {},
      () => ({ code: codeFor(key) }),
    ],
    [
      "a recovery code from a person who has a password",
      {},
      () => ({ code: recovery.plain[0] }),
    ],
    [
      "a wrong password with a good code beside it",
      {},
      () => ({ currentPassword: makeKey(), code: codeFor(key) }),
    ],
    [
      "a wrong code, with no password set",
      noPassword,
      () => ({ code: wrongCodeFor(key) }),
    ],
    [
      "a wrong recovery code, with no password set",
      noPassword,
      () => ({ code: "ZZZZZ-ZZZZZ" }),
    ],
    [
      "a password, with no password set",
      noPassword,
      () => ({ currentPassword: PASSWORD }),
    ],
  ])("refuses %s, changes nothing and leaves a trace", async (_w, extra, body) => {
    turnOn(extra);
    const before = JSON.stringify(h.row);
    const res = await call(route, body());
    expect(res.status).toBe(400);
    expect(JSON.stringify(h.row)).toBe(before);
    expect(types()).toEqual(["TWO_FACTOR_REFUSED"]);
  });

  it.each([
    ["an empty body", {}],
    ["JSON null", null],
  ])("refuses %s", async (_what, body) => {
    turnOn(noPassword);
    const before = JSON.stringify(h.row);
    expect((await call(route, body)).status).toBe(400);
    expect(JSON.stringify(h.row)).toBe(before);
  });

  it.each([
    ["recovery code was used", "twoFactorRecoveryCodes", "[]"],
    ["key was replaced", "twoFactorSecret", "other"],
    ["password was changed", "password", "other"],
  ])("writes nothing if the %s meanwhile", async (_what, field, value) => {
    turnOn();
    h.beforeWrite = () => void (h.row[field] = value);
    const res = await call(route, { currentPassword: PASSWORD });
    expect(res.status).toBe(409);
    expect(res.json.recoveryCodes).toBeUndefined();
    expect(h.row.twoFactorEnabled).toBe(true);
    expect(types()).toEqual(["TWO_FACTOR_REFUSED"]);
  });

  it("no event holds a key, a code, a hash or a password", async () => {
    turnOn();
    const oldRow = { ...h.row };
    await call(route, { currentPassword: "x" + PASSWORD });
    const res = await call(route, { currentPassword: PASSWORD });
    const text = JSON.stringify(h.events);
    expect(h.events).toHaveLength(2);
    for (const secret of [
      key,
      PASSWORD,
      PASSWORD_HASH,
      oldRow.twoFactorSecret as string,
      ...recovery.plain,
      ...recovery.hashed,
      ...((res.json.recoveryCodes as string[] | undefined) ?? []),
    ]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe("turn off", () => {
  it("clears the key and the recovery codes, and sign-in stops asking", async () => {
    turnOn();
    await call(disable, { currentPassword: PASSWORD });
    expect(h.row).toMatchObject({
      twoFactorEnabled: false,
      twoFactorSecret: null,
      twoFactorEnabledAt: null,
      twoFactorRecoveryCodes: null,
    });
    expect(await signIn("")).toBe("IN");
  });

  it("a key that cannot be read is not a pass; a recovery code still works", async () => {
    turnOn({ password: null, twoFactorSecret: "00:00:00" });
    expect((await call(disable, { code: codeFor(key) })).status).toBe(400);
    expect((await call(disable, { code: recovery.plain[1] })).status).toBe(200);
  });
});

describe("new recovery codes", () => {
  it("the new codes sign in, the old ones do not, the app still works", async () => {
    turnOn();
    const res = await call(newCodes, { currentPassword: PASSWORD });
    expect(res.json.recoveryCodes).toHaveLength(10);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await signIn(recovery.plain[0])).toBe("2FA_INVALID");
    expect(await signIn(res.json.recoveryCodes[0])).toBe("IN");
    expect(await signIn(codeFor(key))).toBe("IN");
  });

  it("works for a person who has none stored", async () => {
    turnOn({ twoFactorRecoveryCodes: null });
    const res = await call(newCodes, { currentPassword: PASSWORD });
    expect(res.json.recoveryCodes).toHaveLength(10);
  });

  it("409 when two-factor is off", async () => {
    const res = await call(newCodes, { currentPassword: PASSWORD });
    expect(res.status).toBe(409);
    expect(h.row.twoFactorRecoveryCodes).toBeNull();
  });

  it("says it is off before it looks at the proof", async () => {
    const res = await call(newCodes, { currentPassword: makeKey() });
    expect(res.status).toBe(409);
  });
});

describe("events and status", () => {
  it("enable and refused setup write an event with no key and no code", async () => {
    const started = await call(setup);
    const body = {
      code: codeFor(started.json.manualEntryKey),
      pending: started.json.pending,
    };
    const bad = wrongCodeFor(started.json.manualEntryKey);
    await call(enable, { ...body, code: bad });
    const done = await call(enable, body);
    await call(setup);
    expect(types()).toEqual([
      "TWO_FACTOR_REFUSED",
      "TWO_FACTOR_ENABLED",
      "TWO_FACTOR_REFUSED",
    ]);
    const text = JSON.stringify(h.events);
    for (const secret of [
      started.json.manualEntryKey,
      started.json.pending,
      ...done.json.recoveryCodes,
    ]) {
      expect(text).not.toContain(secret);
    }
    for (const event of h.events) {
      expect(event.userId).toBe("u1");
      expect(Object.keys(event.details)).not.toContain("code");
      expect(Object.values(event.details)).not.toContain(body.code);
      expect(Object.values(event.details)).not.toContain(bad);
    }
  });

  it("status says only on or off, password or not, and how many codes are left", async () => {
    turnOn({ password: null });
    const res = await call(status);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      enabled: true,
      hasPassword: false,
      recoveryCodesLeft: 10,
    });
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("RA-8813: an account with no password can never reach two-factor on with no way in", () => {
  const oauthSignIn = () =>
    (authOptions.callbacks!.signIn as any)({
      user: { id: "u1", email: "a@example.com" },
      account: { provider: "google", type: "oauth" },
    });

  it.each([["null", null], ["empty", ""]])(
    "password %s: setup and enable answer 409, the row is byte-identical, and Google still lets them in",
    async (_label, password) => {
      h.row.password = password;
      const before = JSON.stringify(h.row);

      const started = await call(setup);
      expect(started.status).toBe(409);
      expect(started.json.error.message).toMatch(/Google or Apple/);
      expect(started.json.manualEntryKey).toBeUndefined();
      expect(started.json.pending).toBeUndefined();

      const done = await call(enable, {
        code: codeFor(key),
        pending: sealPendingSecret("u1", key),
      });
      expect(done.status).toBe(409);
      expect(done.json.error.message).toMatch(/Google or Apple/);
      expect(done.json.recoveryCodes).toBeUndefined();

      expect(JSON.stringify(h.row)).toBe(before);
      expect(await oauthSignIn()).toBe(true);
      expect(
        h.events.filter((e) => e.eventType === "TWO_FACTOR_REFUSED").map((e) => e.details.reason),
      ).toEqual(["no_password", "no_password"]);
    },
  );

  it("a password removed between the check and the write: enable writes nothing", async () => {
    const started = await call(setup);
    expect(started.status).toBe(200);
    h.beforeWrite = () => {
      h.row.password = null;
    };
    const done = await call(enable, {
      code: codeFor(started.json.manualEntryKey),
      pending: started.json.pending,
    });
    expect(done.status).toBe(409);
    expect(done.json.recoveryCodes).toBeUndefined();
    expect(h.row.twoFactorEnabled).toBe(false);
    expect(h.row.twoFactorSecret).toBeNull();
    expect(h.row.twoFactorRecoveryCodes).toBeNull();
    expect(await oauthSignIn()).toBe(true);
  });

  it("an account deleted between the check and the write gets 404, not the no-password reason", async () => {
    const started = await call(setup);
    h.beforeWrite = () => {
      h.gone = true;
    };
    const done = await call(enable, {
      code: codeFor(started.json.manualEntryKey),
      pending: started.json.pending,
    });
    expect(done.status).toBe(404);
    expect(done.json.recoveryCodes).toBeUndefined();
  });

  it("with a password, two-factor on still leaves a way in: password and code", async () => {
    const started = await call(setup);
    const done = await call(enable, {
      code: codeFor(started.json.manualEntryKey),
      pending: started.json.pending,
    });
    expect(done.status).toBe(200);
    expect(await oauthSignIn()).toBe("/login?error=2FA_REQUIRED");
    expect(await signIn(codeFor(started.json.manualEntryKey))).toBe("IN");
  });

  it("status reports an empty password as no password", async () => {
    h.row.password = "";
    const res = await call(status);
    expect(res.json.hasPassword).toBe(false);
  });
});
