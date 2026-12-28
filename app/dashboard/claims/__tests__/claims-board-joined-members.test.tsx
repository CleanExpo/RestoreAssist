/**
 * The claims board shows a business's own claims: what its people made for it,
 * and what they made before belonging to any business, but not what they made
 * for another one. Runs the real tenancy helpers over a small database.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { matches } from "@/lib/__tests__/helpers/where-matches";

const day = (n: number) => new Date(Date.UTC(2026, 9, n));
const db = vi.hoisted(() => ({ users: [] as Array<Record<string, unknown>>, invites: [] as Array<Record<string, unknown>> }));

vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: "owner", role: "ADMIN" } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/organization-credits", () => ({
  getMembershipStart: async (userId: string, _email: string, organizationId: string) =>
    db.invites.find((i) => i.userId === userId && i.organizationId === organizationId)?.usedAt ?? null,
}));
vi.mock("@/lib/prisma", () => {
  const claims = () =>
    [
      ["Made for the first business", "mover", day(10)],
      ["Made here", "mover", day(25)],
      ["Made before either", "mover", day(1)],
      ["Made by the owner", "owner", day(10)],
      ["Made at the first business by its owner", "elsewhere", day(10)],
    ].map(([address, userId, createdAt], i) => ({
      id: `cp-${i}`, reportId: `rep-${i}`, currentState: "INTAKE", version: 1, closedAt: null,
      managerReviewRequired: false, createdAt: day(26), updatedAt: day(26),
      report: {
        id: `rep-${i}`, propertyAddress: address, title: null, hazardType: "Water", userId, createdAt,
        user: db.users.find((u) => u.id === userId), workspace: { members: [] },
      },
    }));
  const visible = ({ where }: { where: Record<string, unknown> }) =>
    claims().filter((claim) => matches(claim, where));
  const prisma = {
    $transaction: (run: (tx: unknown) => unknown) => run(prisma),
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => db.users.find((u) => u.id === where.id) ?? null,
      findMany: async ({ where }: { where: Record<string, unknown> }) => db.users.filter((u) => matches(u, where)),
      count: async ({ where }: { where: Record<string, unknown> }) => db.users.filter((u) => matches(u, where)).length,
    },
    claimProgress: {
      findMany: async (args: { where: Record<string, unknown> }) => visible(args),
      count: async (args: { where: Record<string, unknown> }) => visible(args).length,
      groupBy: async (args: { where: Record<string, unknown> }) => [
        { currentState: "INTAKE", _count: { _all: visible(args).length } },
      ],
    },
  };
  return { prisma };
});

import ClaimsIndexPage from "../page";

const person = (id: string, organizationId: string, over = {}) => ({
  id, email: `${id}@example.com`, role: "ADMIN", organizationId, organizationLeftAt: null, organizationLeftId: null, ...over,
});

beforeEach(() => {
  db.users = [
    person("owner", "second"),
    person("elsewhere", "first"),
    person("mover", "second", { role: "USER", organizationLeftAt: day(20), organizationLeftId: "first" }),
  ];
  db.invites = [{ userId: "mover", organizationId: "first", usedAt: day(5) }];
});

const board = async () => renderToStaticMarkup(await ClaimsIndexPage()).replaceAll("<!-- -->", "");

it("leaves out what someone made for the business they were in before", async () => {
  const html = await board();
  for (const shown of ["Made here", "Made before either", "Made by the owner"]) expect(html).toContain(shown);
  expect(html).not.toContain("Made for the first business");
  expect(html).not.toContain("Made at the first business by its owner");
  expect(html).toContain("3 total");
});

it("does the same when the admin is the one who moved", async () => {
  db.users[0] = person("owner", "second", { organizationLeftAt: day(20), organizationLeftId: "first" });
  db.invites.push({ userId: "owner", organizationId: "first", usedAt: day(5) });
  const html = await board();
  expect(html).not.toContain("Made by the owner");
  expect(html).toContain("2 total");
});

it("leaves out everything from before the move when its start isn't known", async () => {
  db.invites = [];
  const html = await board();
  expect(html).not.toContain("Made before either");
  expect(html).toContain("Made here");
});

it("says whose claims it can't include, going by who has left now", async () => {
  expect(await board()).toContain("All claims across the workspace");
  // Left a moment ago, with no record of when they joined.
  db.users.push(person("leaver", "", { organizationId: null, organizationLeftAt: day(22), organizationLeftId: "second" }));
  expect(await board()).toContain("except those made by 1 person who has left");
  db.invites.push({ userId: "leaver", organizationId: "second", usedAt: day(2) });
  expect(await board()).toContain("All claims across the workspace");
  // Someone who came back is one of its people again.
  db.invites.pop();
  Object.assign(db.users.at(-1)!, { organizationId: "second" });
  expect(await board()).toContain("All claims across the workspace");
});
