/**
 * External Clients Route
 * GET /api/integrations/oauth/[provider]/clients - List synced clients
 * POST /api/integrations/oauth/[provider]/clients - Import selected clients
 *
 * REQUIRES: Active paid subscription
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { selectOAuthIntegration } from "@/lib/services/integrations/select-oauth";
import {
  PROVIDER_CONFIG,
  type IntegrationProvider,
} from "@/lib/integrations/oauth-handler";
import {
  checkIntegrationAccess,
  createSubscriptionRequiredResponse,
} from "@/lib/integrations/subscription-guard";
import {
  INTEGRATION_IMPORT_FAILURE_MESSAGE,
  COMPANY_CHANGED,
  CONNECTION_CHANGED,
  ImportRefusedError,
  missingFromSync,
} from "@/lib/integrations/sync-error";
import { apiError, fromException } from "@/lib/api-errors";
import {
  fillBlankClientDetails,
  findClientByEmail,
  holdReportsOfSyncedClient,
  lockClient,
  lockSyncedClient,
  otherPersonWithMailbox,
  sameName,
  type MailboxMatch,
} from "@/lib/clients/keep-client-details";
import { linkLateClient } from "@/lib/clients/link-late-client";
import { readPlace, stillHere, unimportedPage } from "@/lib/integrations/unimported";
import { TX } from "@/lib/integrations/save-synced";
import {
  ConnectionChangedError,
  cameIn,
  heldConnection,
  holdConnection,
  importSourceOf,
  isSentOut,
  notImportable,
} from "@/lib/integrations/synced-marks";
import { zohoCompanyOf } from "@/lib/integrations/zoho/map";
import { asTicked, countParam, readIds, readObject, readRows, searchParam } from "@/lib/integrations/import-request";

/** Another person has this mailbox here. Only somebody who knows can say. */
class SameMailboxError extends Error {
  readonly match: MailboxMatch & { incoming: string };
  constructor(name: string, other: MailboxMatch) {
    const incoming = name.trim() || "This customer";
    // Both people as they were compared, which may not be as the page has them.
    const match = { ...other, incoming };
    super(
      `${incoming} uses the same email as ${match.name}, who is already in RestoreAssist. If they are the same customer, say so to link them. If not, change one of the emails, sync, then retry`,
    );
    this.match = match;
  }
}

const NOT_THE_SAME =
  "Their details changed after you were asked, so nothing was linked. Import them again";

/**
 * What the lists show. The other system's own answer is left out: it holds
 * prices, and not everybody who can open these lists may see those.
 */
const LISTED = {
  id: true,
  externalId: true,
  name: true,
  email: true,
  phone: true,
  address: true,
  contactId: true,
  lastSyncedAt: true,
};

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ provider: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    // Check subscription status - external integrations require paid subscription
    const subscriptionCheck = await checkIntegrationAccess(session.user.id, (await params).provider);
    if (!subscriptionCheck.isAllowed) {
      return NextResponse.json(
        createSubscriptionRequiredResponse(subscriptionCheck),
        { status: 403 },
      );
    }

    const { provider: providerParam } = await params;
    const provider = providerParam.toUpperCase() as IntegrationProvider;

    // Validate provider
    if (!PROVIDER_CONFIG[provider]) {
      return apiError(request, {
        code: "VALIDATION",
        message: `Invalid provider: ${providerParam}`,
        status: 400,
      });
    }

    // Find integration
    const selection = await selectOAuthIntegration({
      prisma, userId: session.user.id, provider, requireReady: false,
      workspaceId: subscriptionCheck.foundingTrialWorkspaceId,
    });
    if (!selection.ok && selection.reason !== "NOT_FOUND") {
      return apiError(request, {
        code: "VALIDATION",
        message: selection.reason === "AMBIGUOUS"
          ? "Multiple connections require an explicit workspace selection."
          : selection.reason === "NOT_READY"
            ? "This connection needs valid credentials and an authorised organisation before syncing."
            : "This provider is not supported by the OAuth integration route.",
        status: selection.reason === "INVALID_PROVIDER" ? 400 : 409,
      });
    }
    const integration = selection.ok ? selection.data : null;

    if (!integration) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Integration not found",
        status: 404,
      });
    }
    // Get synced clients
    const { searchParams } = new URL(request.url);
    const page = countParam(searchParams.get("page"), 1);
    const limit = countParam(searchParams.get("limit"), 50, 100);
    const search = searchParam(searchParams.get("search"));

    if (searchParams.get("unimported") === "1") {
      const from = searchParams.get("after");
      const after = from ? readPlace(from) : null;
      if (from && !after) {
        return apiError(request, {
          code: "VALIDATION",
          message: "This list has changed. Load it again",
          status: 400,
        });
      }
      const { rows: clients, total, version, hasMore, next, connection } = await unimportedPage(
        "clients",
        integration.id,
        await ownRecords(session.user.id),
        { after, take: limit, search },
        (tx, ids) =>
          tx.externalClient.findMany({
            where: { integrationId: integration.id, id: { in: ids } },
            orderBy: { id: "asc" },
            take: limit,
            select: LISTED,
          }),
      );
      return NextResponse.json({
        // A copy this import cannot reach is not told of here.
        clients: clients.map((client) => ({ ...client, contactId: null })),
        pagination: { limit, total, version, hasMore, next },
        // Another one each time it is connected.
        connection,
      });
    }

    const where = {
      integrationId: integration.id,
      ...cameIn,
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: "insensitive" as const } },
              { email: { contains: search, mode: "insensitive" as const } },
            ],
          }
        : {}),
    };

    const [clients, total] = await Promise.all([
      prisma.externalClient.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        select: LISTED,
        orderBy: [{ name: "asc" }, { id: "asc" }],
      }),
      prisma.externalClient.count({ where }),
    ]);

    const importedAs = await stillHere(
      session.user.id,
      integration.workspaceId,
      "client",
      clients.map((client) => client.contactId),
    );
    return NextResponse.json({
      clients: clients.map((client) => ({ ...client, contactId: importedAs(client.contactId) })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "integration-clients-list" });
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ provider: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    // Check subscription status - external integrations require paid subscription
    const subscriptionCheck = await checkIntegrationAccess(session.user.id, (await params).provider);
    if (!subscriptionCheck.isAllowed) {
      return NextResponse.json(
        createSubscriptionRequiredResponse(subscriptionCheck),
        { status: 403 },
      );
    }

    const { provider: providerParam } = await params;
    const provider = providerParam.toUpperCase() as IntegrationProvider;

    // Validate provider
    if (!PROVIDER_CONFIG[provider]) {
      return apiError(request, {
        code: "VALIDATION",
        message: `Invalid provider: ${providerParam}`,
        status: 400,
      });
    }

    // Find integration
    const selection = await selectOAuthIntegration({
      prisma, userId: session.user.id, provider, requireReady: false,
      workspaceId: subscriptionCheck.foundingTrialWorkspaceId,
    });
    if (!selection.ok && selection.reason !== "NOT_FOUND") {
      return apiError(request, {
        code: "VALIDATION",
        message: selection.reason === "AMBIGUOUS"
          ? "Multiple connections require an explicit workspace selection."
          : selection.reason === "NOT_READY"
            ? "This connection needs valid credentials and an authorised organisation before syncing."
            : "This provider is not supported by the OAuth integration route.",
        status: selection.reason === "INVALID_PROVIDER" ? 400 : 409,
      });
    }
    const integration = selection.ok ? selection.data : null;

    if (!integration) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Integration not found",
        status: 404,
      });
    }

    if (integration.status === "DISCONNECTED") {
      return apiError(request, {
        code: "CONFLICT",
        message: `${PROVIDER_CONFIG[provider].name} is disconnected. Connect it again, sync, then import`,
        status: 409,
      });
    }

    const workspaceId = integration.workspaceId ?? null;
    const source = importSourceOf(integration, PROVIDER_CONFIG[provider].name);
    const body = await readObject(request);
    // What was ticked was read from the connection the page was shown. A page
    // that does not say which is older than that, and so is its list.
    if ((body.connection ?? "") !== (source.connection.id ?? "")) {
      return apiError(request, {
        code: "CONFLICT",
        message: `${PROVIDER_CONFIG[provider].name} was connected again since this list was loaded. Load it again, then choose what to import`,
        status: 409,
      });
    }
    const clientIds = readIds(body.clientIds, "clientIds");
    if ("problem" in clientIds) {
      return apiError(request, {
        code: "VALIDATION",
        message: clientIds.problem,
        status: 400,
      });
    }

    // The clients somebody has said these are: { externalId: proof }. The proof
    // names both people as they were shown, so it answers only that question.
    const sameAs = new Map(
      Object.entries(
        body.sameAs && typeof body.sameAs === "object" ? body.sameAs : {},
      ),
    );

    // Get external clients
    const externalClients = await prisma.externalClient.findMany({
      where: {
        integrationId: integration.id,
        externalId: { in: clientIds.filter((id) => !isSentOut(id)) },
      },
      select: { id: true, externalId: true },
      take: clientIds.length,
    });

    // Import to contacts
    const imported: string[] = [];
    const errors: Array<{
      id: string;
      error: string;
      match?: MailboxMatch & { incoming: string };
    }> = missingFromSync(
      clientIds,
      externalClients,
    );
    const { ticked, errors: outOfDate } = asTicked(externalClients, readRows(body.rows));
    errors.push(...outOfDate);

    const own = await ownRecords(session.user.id);
    const connection = heldConnection({ ...integration, userId: session.user.id });
    const importRecord = async (
      row: { id: string; externalId: string },
      lastTry: boolean,
    ): Promise<void> => {
      const { externalId } = row;
      try {
        await prisma.$transaction(async (tx) => {
          // Somebody may disconnect, or connect again, part way through.
          await holdConnection(tx, integration.id, connection);
          await lockSyncedClient(tx, integration.id, externalId);
          // As it is now: a sync may have corrected it since the list was read,
          // or another request imported it.
          const externalClient = await tx.externalClient.findUniqueOrThrow({
            where: { id: row.id, integrationId: integration.id },
          });
          if (externalClient.externalId !== externalId) {
            throw new ImportRefusedError(COMPANY_CHANGED);
          }
          const details = {
            phone: externalClient.phone,
            address: externalClient.address,
            company: provider === "ZOHO" ? zohoCompanyOf(externalClient.rawData) : undefined,
          };
          const refused = notImportable(externalClient, source);
          /** Their jobs that were imported without them get them now. */
          const linkReports = async (contactId: string) => {
            const reports = await holdReportsOfSyncedClient(
              tx,
              integration.id,
              externalId,
              connection,
            );
            if (reports.length === 0) return;
            const client = await tx.client.findUniqueOrThrow({
              where: { id: contactId },
              select: { id: true, name: true },
            });
            await linkLateClient(
              tx,
              { ...own, workspaceId, id: { in: reports } },
              client,
              externalClient.name,
            );
          };
          if (
            externalClient.contactId &&
            (await tx.client.findFirst({
              where: { id: externalClient.contactId, ...own, workspaceId },
              select: { id: true },
            })) &&
            // Held, so it is not deleted just before this says it is here.
            (await lockClient(tx, externalClient.contactId))
          ) {
            // Asked for again. Their details were filled in the first time, so
            // one that is empty now was taken off since and stays off.
            if (!refused) await linkReports(externalClient.contactId);
            return;
          }
          if (refused) throw new ImportRefusedError(refused);
          const saidSame = sameAs.get(externalId);

          // Client.email is required and unique per (userId, email). External
          // records without an email would otherwise all collide on "" - give
          // each one a stable placeholder instead, @client.invalid (RFC 6761).
          // It is made from the row: another company can use the same number.
          // Earlier imports made it from the number, so one of those is theirs
          // only when it has their name and is nobody else's.
          const numbered = `ext-${integration.id}-${externalId}@client`;
          let email = externalClient.email?.trim() ?? "";
          const hasEmail = email !== "";
          if (!hasEmail) {
            const leftover = await tx.client.findFirst({
              where: {
                ...own,
                workspaceId,
                email: { in: [`${numbered}.invalid`, `${numbered}.local`] },
              },
              select: { id: true, name: true, email: true },
            });
            const isTheirs =
              leftover &&
              leftover.name.trim() !== "" &&
              sameName(leftover.name, externalClient.name) &&
              !(await tx.externalClient.findFirst({
                where: { contactId: leftover.id, id: { not: externalClient.id } },
                select: { id: true },
              }));
            email = isTheirs ? leftover.email : `ext-${externalClient.id}@client.invalid`;
          }

          // Email is unique for the user across all workspaces.
          const sameEmail = await findClientByEmail(tx, own, email);
          if (sameEmail && sameEmail.workspaceId !== workspaceId) {
            throw new Error("Client email belongs to another workspace");
          }

          let contactId: string;
          // Still there, and nobody has corrected its email since.
          const held = sameEmail && (await lockClient(tx, sameEmail.id));
          if (sameEmail && held?.email === sameEmail.email) {
            // Two people can share a mailbox. The second is not the first, so
            // ask rather than fold them into one client.
            const other = hasEmail
              ? await otherPersonWithMailbox(tx, held, externalClient)
              : null;
            if (other && saidSame !== other.proof) {
              throw new SameMailboxError(externalClient.name, other);
            }
            // A yes was for two people who are not the two there are now.
            if (saidSame !== undefined && !other) throw new ImportRefusedError(NOT_THE_SAME);
            // This client is already in RestoreAssist. Its details are what the
            // business keeps here, so only the empty ones are filled in.
            contactId = sameEmail.id;
            await fillBlankClientDetails(tx, contactId, details);
          } else {
            if (saidSame !== undefined) throw new ImportRefusedError(NOT_THE_SAME);
            const created = await tx.client.create({
              data: {
                userId: session.user.id,
                workspaceId,
                name: externalClient.name,
                email,
                phone: externalClient.phone,
                address: externalClient.address,
                company: details.company,
              },
              select: { id: true },
            });
            contactId = created.id;
          }

          await tx.externalClient.update({
            where: { id: externalClient.id, integrationId: integration.id },
            data: { contactId },
            select: { id: true },
          });

          await linkReports(contactId);
        }, TX);

        imported.push(externalId);
      } catch (err) {
        if (err instanceof SameMailboxError) {
          errors.push({ id: externalId, error: err.message, match: err.match });
          return;
        }
        if (err instanceof ConnectionChangedError) {
          errors.push({ id: externalId, error: CONNECTION_CHANGED });
          return;
        }
        if (err instanceof ImportRefusedError) {
          errors.push({ id: externalId, error: err.message });
          return;
        }
        // Somebody made a client with this email a moment before this one could.
        // It is there now, so this try finds it.
        if ((err as { code?: string }).code === "P2002" && !lastTry) {
          return importRecord(row, true);
        }
        console.error("External client import error:", err);
        errors.push({ id: externalId, error: INTEGRATION_IMPORT_FAILURE_MESSAGE });
      }
    };
    for (const row of ticked) await importRecord(row, false);

    // RA-7663 — same truth-telling as the jobs import: nothing imported and at
    // least one failure is a failed import (422), never success: true.
    const failed = errors.length;
    const nothingImported = imported.length === 0 && failed > 0;
    return NextResponse.json(
      {
        success: !nothingImported,
        imported: imported.length,
        failed,
        errors,
        message:
          `Imported ${imported.length} clients from ${PROVIDER_CONFIG[provider].name}` +
          (failed > 0 ? `; ${failed} could not be imported` : ""),
      },
      { status: nothingImported ? 422 : 200 },
    );
  } catch (error) {
    return fromException(request, error, {
      stage: "integration-clients-import",
    });
  }
}
