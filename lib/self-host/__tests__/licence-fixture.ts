import { generateKeyPairSync, sign } from "node:crypto";

/** A throwaway signing pair: nothing here is, or resembles, the owner's key. */
export function licenceSigner() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    issue(overrides: Record<string, unknown> = {}): string {
      const payload = {
        licenceId: "lic_test_1",
        businessName: "Example Restoration",
        seats: 3,
        expiresAt: "2099-01-01T00:00:00.000Z",
        plan: "standard",
        ...overrides,
      };
      const head = `RA1.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
      return `${head}.${sign(null, Buffer.from(head), privateKey).toString("base64url")}`;
    },
  };
}
