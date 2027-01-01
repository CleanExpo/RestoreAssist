import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  resolveClientReach,
  resolveInspectionWrite,
  type SessionLike,
} from "@/lib/auth/assert-tenancy";
import { canUseOwnerJobActions } from "@/lib/inspections/job-actions";
import { getResourceTenant, resourceBillsToCaller } from "@/lib/organization-credits";
import { isDemoJob } from "./demo-job";
import { CLIENT_NOT_REACHABLE, type TextsShown } from "./texts-after-switch";
import { resolveJobTwilio, type WorkspaceTwilio } from "./twilio-client";

export type SuppressReason =
  | "DEMO_JOB"
  | "UPDATES_OFF"
  | "CLIENT_OPTED_OUT"
  | "NO_MOBILE"
  | "NUMBER_CHANGED"
  | "NOT_THIS_BUSINESS"
  | "ACCESS_CHANGED"
  | "BUSINESS_UNCLEAR"
  | "CLIENT_NOT_OURS"
  | "CLIENT_BUSINESS_UNCLEAR"
  | "PLAN_INACTIVE"
  | "ADDON_INACTIVE"
  | "NOT_CONNECTED";

/** Plain words for the person who pressed the button. */
export const SUPPRESS_MESSAGE: Record<SuppressReason, string> = {
  DEMO_JOB: "This is a demo job, so no texts are sent for it.",
  UPDATES_OFF: "Texts are off for this job. Turn on \"Text the client too\" on the job page.",
  CLIENT_OPTED_OUT: "This client asked not to receive updates.",
  NO_MOBILE: "There's no mobile number for the client on this job.",
  NUMBER_CHANGED: "The client's mobile changed since texts were turned on. Turn texts on again on the job page to confirm the new number.",
  NOT_THIS_BUSINESS: "This job belongs to another business, so it can't be texted from here.",
  ACCESS_CHANGED: "This job was changed or reassigned just now, so no text was sent. Refresh the page.",
  BUSINESS_UNCLEAR: "We couldn't tell which business this job belongs to, so no text was sent. This can happen when the owner has more than one organisation.",
  CLIENT_NOT_OURS: "The client on this job belongs to another business, so they can't be texted from here.",
  CLIENT_BUSINESS_UNCLEAR: "The business owner has more than one organisation and we couldn't tell which one this client belongs to, so no text was sent.",
  PLAN_INACTIVE: "Texts need a current RestoreAssist plan. Ask the business owner to check billing.",
  ADDON_INACTIVE: "Texts need the Voice + Phone + SMS add-on.",
  NOT_CONNECTED: "Connect your Twilio account in Settings → AI Providers and click 'Check account' before texts can be sent.",
};

/**
 * The client's mobile in international form, read by the business's country,
 * or null for a landline, a number it cannot place, or nothing.
 */
export function toMobileE164(raw: string | null | undefined, country: "AU" | "NZ"): string | null {
  if (!raw) return null;
  const c = raw.replace(/[\s().-]/g, "");
  // Written in international form: trusted for either country.
  if (/^\+614\d{8}$/.test(c)) return c;
  if (/^\+642\d{7,9}$/.test(c)) return c;
  if (country === "AU" && /^04\d{8}$/.test(c)) return `+61${c.slice(1)}`;
  if (country === "NZ" && /^02\d{7,9}$/.test(c)) return `+64${c.slice(1)}`;
  return null;
}

type ResourceOrg = { id: string; name: string; country: string | null } | null;

/**
 * The organisation a job or client belongs to (RA-7893: from its creator and
 * creation date). Never the creator's current organisation, which may be a
 * later employer. Null when the record does not say: one made by an owner with
 * several organisations could be any of theirs.
 */
async function resourceOrganisation(creatorId: string, createdAt: Date): Promise<ResourceOrg> {
  const tenant = await getResourceTenant(creatorId, createdAt);
  if (!tenant) return null;
  const select = { id: true, name: true, country: true } as const;
  if (tenant.organizationId) {
    return prisma.organization.findUnique({ where: { id: tenant.organizationId }, select });
  }
  const owned = await prisma.organization.findMany({
    where: { ownerId: tenant.ownerId },
    select,
    take: 2,
  });
  return owned.length === 1 ? owned[0] : null;
}

export type TextPermission =
  | { ok: true; clientId: string; phone: string; mobile: string; business: string; twilio: WorkspaceTwilio }
  /** The client's details are set only once the client is proven to be this business's. */
  | { ok: false; reason: SuppressReason; clientId: string | null; phone: string | null; mobile: string | null };

/**
 * May this job text its client right now, and if not, why not?
 *
 * The one answer. The job page shows it, the switch turns on only when it says
 * yes, and the sender asks again just before each text. Add a new rule here,
 * never in a caller.
 */
export async function mayTextClient(input: {
  inspectionId: string;
  /** The signed-in user. The job and its client must bill to their business. */
  actorUserId: string;
  /**
   * The caller's own reach over the job, or null when they have none. Asked
   * again for the last read, so a role or assignment lost meanwhile counts.
   */
  scope?: () => Promise<Prisma.InspectionWhereInput | null>;
  /** Turning texts on: the client and number being agreed to, in place of the saved ones. */
  agreeing?: { clientId: string; mobile: string | null };
}): Promise<TextPermission> {
  const reach = async () => (input.scope ? input.scope() : {});
  const read = async (scope: Prisma.InspectionWhereInput | null) => {
    if (!scope) return null;
    return prisma.inspection.findFirst({
      where: { AND: [{ id: input.inspectionId }, scope] },
      select: {
        userId: true,
        createdAt: true,
        inspectionNumber: true,
        isSample: true,
        smsUpdatesEnabled: true,
        smsConsentMobile: true,
        report: { select: { isSample: true } },
        client: {
          select: {
            id: true,
            phone: true,
            email: true,
            isSample: true,
            pulseOptOut: true,
            userId: true,
            createdAt: true,
          },
        },
      },
    });
  };
  const no = (
    reason: SuppressReason,
    known: { clientId: string | null; phone: string | null; mobile: string | null } = { clientId: null, phone: null, mobile: null },
  ) => ({ ok: false, reason, ...known }) as const;

  const first = await read(await reach());
  if (!first) return no("ACCESS_CHANGED");
  const owner = { userId: first.userId, createdAt: first.createdAt };
  const org = await resourceOrganisation(owner.userId, owner.createdAt);
  const jobIsOurs = org !== null && (await resourceBillsToCaller(input.actorUserId, owner));
  const clientIsOurs =
    jobIsOurs && (!first.client || (await resourceBillsToCaller(input.actorUserId, first.client)));
  // One owner can have several organisations, and each texts under its own name.
  const clientOrg =
    clientIsOurs && first.client
      ? await resourceOrganisation(first.client.userId, first.client.createdAt)
      : org;
  const sameOrg = clientIsOurs && clientOrg?.id === org?.id;
  // The caller's access and the account, side by side: neither is left to go
  // stale while the other is looked up.
  const [scope, account] = await Promise.all([reach(), sameOrg ? resolveJobTwilio(owner) : null]);

  // Assignment, consent and number are read last and in one query, so they agree
  // with each other and nothing slow comes between this read and the answer.
  const job = await read(scope);
  if (!job || job.client?.id !== first.client?.id || job.client?.userId !== first.client?.userId) {
    return no("ACCESS_CHANGED");
  }
  const client = job.client;
  const mobile = toMobileE164(client?.phone, org?.country === "NZ" ? "NZ" : "AU");
  // First, so it holds whatever the business, plan, add-on or switch says.
  if (isDemoJob(job, mobile)) return no("DEMO_JOB");
  if (!org) return no("BUSINESS_UNCLEAR");
  if (!jobIsOurs) return no("NOT_THIS_BUSINESS");
  if (clientIsOurs && !clientOrg) return no("CLIENT_BUSINESS_UNCLEAR");
  if (!sameOrg || !account) return no("CLIENT_NOT_OURS");
  if (input.agreeing && input.agreeing.clientId !== client?.id) return no("ACCESS_CHANGED");
  const known = { clientId: client?.id ?? null, phone: client?.phone ?? null, mobile };
  if (client?.pulseOptOut) return no("CLIENT_OPTED_OUT", known);
  if (!client?.phone || !mobile) return no("NO_MOBILE", known);
  if (!account.ok) return no(account.reason, known);
  // Consent last: these two are the only refusals that turning texts on fixes.
  if (!input.agreeing && !job.smsUpdatesEnabled) return no("UPDATES_OFF", known);
  const agreed = input.agreeing
    ? toMobileE164(input.agreeing.mobile, org.country === "NZ" ? "NZ" : "AU")
    : job.smsConsentMobile;
  if (mobile !== agreed) return no("NUMBER_CHANGED", known);
  return {
    ok: true,
    clientId: client.id,
    phone: client.phone,
    mobile,
    business: org.name.trim() || "Your restoration company",
    twilio: account.twilio,
  };
}

/**
 * Owner actions on a job, by the role in the database. The session keeps a role
 * for weeks after a demotion, and texts spend the business's own money.
 */
export async function hasOwnerJobActions(userId: string, ownerId: string): Promise<boolean> {
  const caller = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
  return canUseOwnerJobActions({ role: caller?.role, callerId: userId, ownerId });
}

/**
 * Whether this caller may also see the linked client. Managing a job is not
 * seeing its client: a former employee's job can be linked to a client of
 * their own.
 */
export async function canReachClient(session: SessionLike, clientId: string): Promise<boolean> {
  const reach = await resolveClientReach(session);
  if (!reach.ok) return false;
  const client = await prisma.client.findFirst({
    where: { AND: [{ id: clientId }, reach.data] },
    select: { id: true },
  });
  return client !== null;
}

export interface ClientTextControls {
  /** PATCH /api/inspections/[id] would accept this caller's change to the switch. */
  canManageTexts: boolean;
  /** The linked client's number, only when the caller may also see that client. */
  client?: { phone: string | null };
  /**
   * What the texting rule says now, not what was last saved. Absent for a
   * caller who may not manage texts; not known when the check failed.
   */
  texts?: TextsShown;
}

/**
 * What the job page may show this caller about texting the client. Managing
 * texts needs the owner actions AND write reach: a manager who can open a
 * colleague's job but not edit it (D-023) is not offered the switch.
 *
 * Decides what the page shows, never whether the job opens: the caller has
 * already passed the read reach.
 */
export async function clientTextControls(
  session: SessionLike & { user: { id: string } },
  job: { id: string; userId: string; clientId: string | null },
): Promise<ClientTextControls> {
  // A lookup that fails never stops the job opening, and never reads as "off".
  let canManageTexts = false;
  try {
    canManageTexts =
      (await hasOwnerJobActions(session.user.id, job.userId)) &&
      (await resolveInspectionWrite(session, job.id)).ok;
    return canManageTexts ? await readTextControls(session, job) : { canManageTexts };
  } catch (err) {
    console.error("[client-text] check failed:", err instanceof Error ? err.name : "error");
    return { canManageTexts, texts: UNCHECKED };
  }
}

const UNCHECKED: TextsShown = {
  on: null,
  canTurnOn: false,
  reason: "We couldn't check texts for this job. Refresh the page.",
};

/** For a caller already allowed to manage the texts. */
async function readTextControls(
  session: SessionLike & { user: { id: string } },
  job: { id: string; userId: string; clientId: string | null },
): Promise<ClientTextControls> {
  const answer = await mayTextClient({ inspectionId: job.id, actorUserId: session.user.id });
  // The client was changed after the page read the job: never show one client
  // with the other's number.
  if (answer.clientId !== null && answer.clientId !== job.clientId) {
    return { canManageTexts: true, texts: UNCHECKED };
  }
  const reachable = answer.clientId !== null && (await canReachClient(session, answer.clientId));
  // The number the answer is about, never one read separately.
  const client = reachable ? { client: { phone: answer.phone } } : {};
  if (answer.ok) {
    return { canManageTexts: true, ...client, texts: { on: true, canTurnOn: false } };
  }
  const fixedBySwitch = answer.reason === "UPDATES_OFF" || answer.reason === "NUMBER_CHANGED";
  if (!reachable && fixedBySwitch) {
    return { canManageTexts: true, texts: { on: false, canTurnOn: false, reason: CLIENT_NOT_REACHABLE } };
  }
  return {
    canManageTexts: true,
    ...client,
    texts: {
      on: false,
      canTurnOn: fixedBySwitch,
      ...(answer.reason === "UPDATES_OFF" ? {} : { reason: SUPPRESS_MESSAGE[answer.reason] }),
    },
  };
}
