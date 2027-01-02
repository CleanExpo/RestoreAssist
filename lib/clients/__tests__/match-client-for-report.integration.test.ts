/**
 * WP-02 / walkthrough finding 2 — a new report must never attach to an
 * existing client by NAME alone, and must never rewrite that client's email or
 * address. Real database; runs when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";
import { resolveClientMatchScope } from "@/lib/auth/assert-tenancy";
import { matchClientForReport } from "../match-client-for-report";

const HAS_DB = !!process.env.DATABASE_URL;
const S = `wp02-${Date.now().toString(36)}`;
let userId = "";
let firstId = "";

const run = async (input: Parameters<typeof matchClientForReport>[3]) => {
  const scope = await resolveClientMatchScope(userId);
  return prisma.$transaction((tx) => matchClientForReport(tx, userId, scope, input));
};

describe.skipIf(!HAS_DB)("client matching for a new report (WP-02)", () => {
  beforeAll(async () => {
    const u = await prisma.user.create({ data: { email: `${S}-u@test.local` } });
    userId = u.id;
    const c = await prisma.client.create({
      data: {
        name: "Test Owner",
        email: `${S}-a@test.local`,
        phone: null,
        address: "1 Alpha St",
        userId,
      },
    });
    firstId = c.id;
  });

  afterAll(async () => {
    await prisma.client.deleteMany({ where: { userId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: userId } }).catch(() => {});
    await prisma.$disconnect();
  });

  it("a second customer with the same name and a different email becomes a new client", async () => {
    const r = await run({
      name: "Test Owner",
      email: `${S}-b@test.local`,
      phone: null,
      address: "2 Beta St",
    });
    expect(r.clientId).not.toBeNull();
    expect(r.clientId).not.toBe(firstId);
  });

  it("the first customer's email and address are untouched", async () => {
    const first = await prisma.client.findUniqueOrThrow({
      where: { id: firstId },
      select: { email: true, address: true },
    });
    expect(first.email).toBe(`${S}-a@test.local`);
    expect(first.address).toBe("1 Alpha St");
  });

  it("the same email reaches the same client, fills a blank phone, and keeps the stored address", async () => {
    const r = await run({
      name: "test  owner",
      email: `${S}-A@test.local`,
      phone: "0400 000 000",
      address: "9 Gamma St",
    });
    expect(r.clientId).toBe(firstId);
    const first = await prisma.client.findUniqueOrThrow({
      where: { id: firstId },
      select: { phone: true, address: true },
    });
    expect(first.phone).toBe("0400 000 000");
    expect(first.address).toBe("1 Alpha St");
  });

  it("the same email under another name is linked to nobody, and says so", async () => {
    const r = await run({
      name: "Someone Else Entirely",
      email: `${S}-a@test.local`,
      phone: "0499 999 999",
      address: "9 Gamma St",
    });
    expect(r.clientId).toBeNull();
    expect(r.warning).toMatch(/different name/);
    expect(await prisma.client.count({ where: { userId } })).toBe(2);
  });

  it("a client kept in a workspace is not reached from a report outside it", async () => {
    const workspace = await prisma.workspace.create({ data: { name: S, slug: S, ownerId: userId } });
    await prisma.client.create({
      data: { userId, workspaceId: workspace.id, name: "Kept Apart", email: `${S}-w@test.local` },
    });
    const r = await run({
      name: "Kept Apart",
      email: `${S}-w@test.local`,
      phone: "0400 000 000",
      address: "1 Epsilon St",
    });
    expect(r).toMatchObject({ clientId: null, warning: expect.any(String) });
    expect(r.warning).toMatch(/another business or workspace/);
    // Once it is the only workspace they are in, it is their own client.
    await prisma.workspaceMember.create({ data: { workspaceId: workspace.id, userId, status: "ACTIVE" } });
    const own = await prisma.client.findFirstOrThrow({ where: { workspaceId: workspace.id } });
    expect(await run({ name: "Kept Apart", email: `${S}-w@test.local`, phone: null, address: "" })).toEqual({
      clientId: own.id,
    });
    await prisma.client.deleteMany({ where: { workspaceId: workspace.id } });
    await prisma.workspace.delete({ where: { id: workspace.id } });
  });

  it("a name corrected while the report is saved is the one compared", async () => {
    const mailbox = `${S}-held@test.local`;
    const held = await prisma.client.create({ data: { userId, name: "First Name", email: mailbox } });
    let sent!: ReturnType<typeof run>;
    await prisma.$transaction(async (tx) => {
      await tx.client.update({ where: { id: held.id }, data: { name: "Somebody Else" } });
      sent = run({ name: "First Name", email: mailbox, phone: "1", address: "" });
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect((await sent).clientId).toBeNull();
    expect((await prisma.client.findUniqueOrThrow({ where: { id: held.id } })).phone).toBeNull();
    await prisma.client.delete({ where: { id: held.id } });
  });

  it("a name saved from a form is the same name", async () => {
    const made = await prisma.client.create({
      data: { userId, name: "Pat O&#x27;Brien", email: `${S}-pat@test.local` },
    });
    expect(await run({ name: "Pat O'Brien", email: `${S}-pat@test.local`, phone: null, address: "" })).toEqual({
      clientId: made.id,
    });
  });

  it("two clients with the email give neither, and no third", async () => {
    const mailbox = `${S}-both@test.local`;
    for (const email of [mailbox, mailbox.toUpperCase()]) {
      await prisma.client.create({ data: { userId, name: "Sam Lee", email } });
    }
    const before = await prisma.client.count({ where: { userId } });
    expect(await run({ name: "Sam Lee", email: mailbox, phone: null, address: "" })).toMatchObject({
      clientId: null,
      warning: expect.stringMatching(/more than one client/),
    });
    expect(await prisma.client.count({ where: { userId } })).toBe(before);
  });

  it("an address saved in its encoded form is found, not made again", async () => {
    await prisma.client.create({
      data: { userId, name: "Kim Shea", email: `o&#x27;shea-${S}@test.local` },
    });
    expect(await run({ name: "Kim Shea", email: `o'shea-${S}@test.local`, phone: null, address: "" })).toMatchObject({
      clientId: null,
      warning: expect.stringMatching(/stored incorrectly/),
    });
  });

  it("finds a client whose email was saved with a space after it", async () => {
    const made = await prisma.client.create({ data: { userId, name: "Lee Ray", email: `${S}-sp@test.local ` } });
    expect(await run({ name: "Lee Ray", email: `${S}-sp@test.local`, phone: null, address: "" })).toEqual({
      clientId: made.id,
    });
  });

  it("saves the report when a sample client holds the email", async () => {
    await prisma.client.create({ data: { userId, name: "Sample", email: `${S}-demo@test.local`, isSample: true } });
    expect(await run({ name: "Sample", email: `${S}-demo@test.local`, phone: null, address: "" })).toMatchObject({
      clientId: null,
      warning: expect.stringMatching(/sample client/),
    });
  });

  it("never gives a job's report to somebody other than the job's client", async () => {
    const before = await prisma.client.count({ where: { userId } });
    const ask = (name: string, email: string) => run({ name, email, phone: null, address: "", jobClientId: firstId });
    expect(await ask("New Person", `${S}-new@test.local`)).toMatchObject({
      clientId: null,
      warning: expect.stringMatching(/different client/),
    });
    expect(await ask("Test Owner", `${S}-b@test.local`)).toMatchObject({ clientId: null });
    expect(await ask("Test Owner", `${S}-a@test.local`)).toEqual({ clientId: firstId });
    expect(await prisma.client.count({ where: { userId } })).toBe(before);
  });

  it("a name match with no email never links to the existing client", async () => {
    const r = await run({
      name: "Test Owner",
      email: null,
      phone: null,
      address: "3 Delta St",
    });
    expect(r.clientId).toBeNull();
    expect(r.warning).toMatch(/email/i);
  });
});
