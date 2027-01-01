/**
 * The real sender, the real receiver, a real signature and a real Postgres
 * (`npm run test:db`). Only the network hop and the licence key are replaced.
 */
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { licenceSigner } from "./licence-fixture";

const { key } = vi.hoisted(() => ({ key: { pem: "" } }));
vi.mock("@/lib/licence/licence", async (original) => {
  const actual = await original<typeof import("@/lib/licence/licence")>();
  return {
    ...actual,
    get LICENCE_PUBLIC_KEY_PEM() {
      return key.pem;
    },
  };
});

import { POST } from "@/app/api/self-host/beacon/route";
import { prisma } from "@/lib/prisma";
import { sendBeacon } from "../beacon";

const licenceId = "lic_beacon_integration";

describe.skipIf(!process.env.DATABASE_URL)("beacon, end to end", () => {
  const statuses: number[] = [];
  const clear = async () => {
    await prisma.selfHostedCopy.deleteMany({ where: { licenceId } });
    await prisma.rateLimitHit.deleteMany({ where: { key: { startsWith: "self-host-beacon" } } });
  };

  beforeAll(async () => {
    await clear();
    const signer = licenceSigner();
    key.pem = signer.publicKeyPem;
    vi.stubEnv("RESTOREASSIST_LICENCE", signer.issue({ licenceId, expiresAt: "2020-01-01T00:00:00Z" }));
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const response = await POST(
        new NextRequest(url, { method: init.method, body: init.body, headers: init.headers }),
      );
      statuses.push(response.status);
      return response;
    });
  });
  afterEach(() => void (statuses.length = 0));
  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await clear();
  });

  it("an ended licence still reports, and the next report replaces the last", async () => {
    vi.stubEnv("GIT_SHA", "release-1");
    await sendBeacon();
    const first = await prisma.selfHostedCopy.findUniqueOrThrow({ where: { licenceId } });
    expect(Object.keys(first).sort()).toEqual(["healthy", "lastSeenAt", "licenceId", "version"]);
    expect(first.version).toBe("release-1");

    vi.stubEnv("GIT_SHA", "release-2");
    await sendBeacon();
    expect(statuses).toEqual([204, 204]);
    const rows = await prisma.selfHostedCopy.findMany({ where: { licenceId } });
    expect(rows.map((r) => r.version)).toEqual(["release-2"]);
    expect(rows[0].lastSeenAt.getTime()).toBeGreaterThanOrEqual(first.lastSeenAt.getTime());
  });

  it("reports are refused once one licence sends too many", async () => {
    for (let i = 0; i < 12; i += 1) await sendBeacon();
    expect(statuses).toContain(429);
  });
});
