/** RA-8776 - the sealed, not-yet-proven two-factor key. */

import crypto from "crypto";
import { describe, expect, it } from "vitest";
import * as OTPAuth from "otpauth";
import { encrypt } from "@/lib/credential-vault";
import { openPendingSecret, sealPendingSecret } from "../two-factor-pending";

process.env.CREDENTIAL_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");

const secret = new OTPAuth.Secret({ size: 20 }).base32;
const invalid = { ok: false, reason: "pending_invalid" };
const good = () => ({
  purpose: "two-factor-setup",
  userId: "u1",
  secret,
  expiresAt: Date.now() + 60_000,
});

describe("sealed pending key", () => {
  it("opens for the person it was made for, and does not show the key", () => {
    const sealed = sealPendingSecret("u1", secret);
    expect(sealed).not.toContain(secret);
    expect(openPendingSecret("u1", sealed)).toEqual({
      ok: true,
      secretBase32: secret,
    });
  });

  it("CONTROL: the hand-made payload below is accepted when nothing is wrong", () => {
    expect(openPendingSecret("u1", encrypt(JSON.stringify(good())))).toEqual({
      ok: true,
      secretBase32: secret,
    });
  });

  it.each([
    ["another purpose", { purpose: "other" }],
    ["no purpose", { purpose: undefined }],
    ["another user", { userId: "u2" }],
    ["no key", { secret: "" }],
    ["a key that is not text", { secret: 1 }],
    ["no expiry", { expiresAt: undefined }],
    ["an expiry that is not a number", { expiresAt: "9e15" }],
  ])("refuses a genuine vault value with %s", (_what, change) => {
    const sealed = encrypt(JSON.stringify({ ...good(), ...change }));
    expect(openPendingSecret("u1", sealed)).toEqual(invalid);
  });

  it.each([["null"], ["not json"], ['"text"']])(
    "refuses a genuine vault value that holds %s",
    (text) => {
      expect(openPendingSecret("u1", encrypt(text))).toEqual(invalid);
    },
  );

  it("refuses a value sealed with another key", () => {
    const sealed = encrypt(JSON.stringify(good()), crypto.randomBytes(32));
    expect(openPendingSecret("u1", sealed)).toEqual(invalid);
  });

  it("refuses a correct value whose tag was cut to 4 bytes", () => {
    const [iv, tag, text] = sealPendingSecret("u1", secret).split(":");
    expect(openPendingSecret("u1", `${iv}:${tag.slice(0, 8)}:${text}`)).toEqual(
      invalid,
    );
  });

  it.each([[undefined], [null], [1], [{}], [""], ["a:b:c"]])(
    "refuses %j",
    (value) => {
      expect(openPendingSecret("u1", value)).toEqual(invalid);
    },
  );
});
