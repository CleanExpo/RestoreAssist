/**
 * The export asked the database for fields that do not exist, so every
 * download failed. A mocked database accepts any field, so each query is
 * checked against the real schema here.
 */
import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";

const queries = vi.hoisted(() => [] as Array<[string, Record<string, unknown>]>);

vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: "user-1" } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async () => null }));
vi.mock("@/lib/prisma", () => {
  const record = (model: string, result: unknown) => async (args: Record<string, unknown>) => {
    queries.push([model, args]);
    return result;
  };
  return {
    prisma: {
      user: {
        findUnique: record("User", {
          id: "user-1",
          email: "user-1@test.local",
          createdAt: new Date(),
          organizationId: null,
          organizationLeftAt: null,
          organizationLeftId: null,
        }),
      },
      userInvite: { findFirst: record("UserInvite", null) },
      report: { findMany: record("Report", []) },
      client: { findMany: record("Client", []) },
      inspection: { findMany: record("Inspection", []) },
      estimate: { findMany: record("Estimate", []) },
    },
  };
});

import { GET } from "../route";

function unknownFields(modelName: string, args: Record<string, unknown>): string[] {
  const model = Prisma.dmmf.datamodel.models.find((m) => m.name === modelName)!;
  return (["where", "orderBy", "select", "include"] as const).flatMap((part) =>
    Object.entries((args[part] ?? {}) as Record<string, unknown>).flatMap(([name, value]) => {
      if (name === "OR") {
        return (value as Record<string, unknown>[]).flatMap((where) => unknownFields(modelName, { where }));
      }
      const field = model.fields.find((f) => f.name === name);
      if (!field) return [`${modelName}.${name}`];
      return field.kind === "object" && value && typeof value === "object"
        ? unknownFields(field.type, value as Record<string, unknown>)
        : [];
    }),
  );
}

it("asks only for fields the database has", async () => {
  const res = await GET(new NextRequest("http://localhost/api/user/export"));

  expect(res.status).toBe(200);
  expect([...new Set(queries.map(([model]) => model))].sort()).toEqual(["Client", "Estimate", "Inspection", "Report", "User", "UserInvite"]);
  expect(queries.flatMap(([model, args]) => unknownFields(model, args))).toEqual([]);
});
