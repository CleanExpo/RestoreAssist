/**
 * Per-workspace keys for OPTIONAL property-data sources (Geoscape, LINZ).
 * Encrypted at rest with the shared credential vault (AES-256-GCM). The
 * plaintext key is returned only to server-side lookup code, never to a browser.
 */

import { prisma } from "@/lib/prisma";
import { decrypt, encrypt } from "@/lib/credential-vault";

export type PropertyDataProvider = "GEOSCAPE" | "LINZ";
export const PROPERTY_DATA_PROVIDERS: readonly PropertyDataProvider[] = [
  "GEOSCAPE",
  "LINZ",
];

export function isPropertyDataProvider(v: unknown): v is PropertyDataProvider {
  return typeof v === "string" && (PROPERTY_DATA_PROVIDERS as readonly string[]).includes(v);
}

export function maskKey(key: string): string {
  if (key.length <= 8) return "•".repeat(key.length);
  return `${key.slice(0, 4)}${"•".repeat(8)}${key.slice(-4)}`;
}

/** Server-only: the active plaintext key for this workspace, or null. */
export async function getPropertyDataKey(
  workspaceId: string,
  provider: PropertyDataProvider,
): Promise<string | null> {
  const row = await prisma.propertyDataConnection.findFirst({
    where: { workspaceId, provider, status: "ACTIVE" },
    select: { encryptedCredentials: true },
  });
  if (!row?.encryptedCredentials) return null;
  try {
    const key = (JSON.parse(decrypt(row.encryptedCredentials)) as { apiKey?: string })
      .apiKey?.trim();
    return key ? key : null;
  } catch {
    return null;
  }
}

export async function listPropertyDataConnections(workspaceId: string) {
  const rows = await prisma.propertyDataConnection.findMany({
    where: { workspaceId },
    select: {
      provider: true,
      status: true,
      encryptedCredentials: true,
      updatedAt: true,
    },
    take: PROPERTY_DATA_PROVIDERS.length,
  });
  return rows.map((r) => {
    let maskedKey = "••••••••";
    try {
      maskedKey = maskKey(
        (JSON.parse(decrypt(r.encryptedCredentials)) as { apiKey: string }).apiKey,
      );
    } catch {
      /* keep the generic mask */
    }
    return {
      provider: r.provider as PropertyDataProvider,
      status: r.status,
      maskedKey,
      updatedAt: r.updatedAt.toISOString(),
    };
  });
}

export async function savePropertyDataKey(input: {
  workspaceId: string;
  provider: PropertyDataProvider;
  apiKey: string;
  userId: string;
}): Promise<void> {
  const apiKey = input.apiKey.trim();
  if (!apiKey) throw new Error("API key must not be empty");
  const encryptedCredentials = encrypt(JSON.stringify({ apiKey }));
  await prisma.propertyDataConnection.upsert({
    where: {
      workspaceId_provider: {
        workspaceId: input.workspaceId,
        provider: input.provider,
      },
    },
    create: {
      workspaceId: input.workspaceId,
      provider: input.provider,
      encryptedCredentials,
      createdByUserId: input.userId,
    },
    update: { encryptedCredentials, status: "ACTIVE" },
  });
}

export async function disablePropertyDataKey(
  workspaceId: string,
  provider: PropertyDataProvider,
): Promise<void> {
  await prisma.propertyDataConnection.updateMany({
    where: { workspaceId, provider },
    data: { status: "DISABLED" },
  });
}
