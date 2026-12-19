/**
 * Optional property-data keys (Geoscape, LINZ) for the address-to-layout
 * lookup. The free default (OpenStreetMap) needs no key. A business adds one
 * of these only if it wants that source on its OWN account.
 *
 * GET    — masked keys for the caller's workspace (any member).
 * POST   — { provider, apiKey } save or replace (owners and managers).
 * DELETE — { provider } switch off (owners and managers).
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { checkPaymentGate } from "@/lib/workspace/payment-gate";
import { hasPermission } from "@/lib/workspace/permissions";
import { apiError, fromException } from "@/lib/api-errors";
import {
  disablePropertyDataKey,
  isPropertyDataProvider,
  listPropertyDataConnections,
  savePropertyDataKey,
} from "@/lib/property/outline/connections";

export const dynamic = "force-dynamic";

async function settingsGate(req: NextRequest, needManage: boolean) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return {
      response: apiError(req, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 }),
    };
  }
  const gate = await checkPaymentGate(session.user.id);
  if (!gate.allowed) return { response: gate.response };
  if (needManage) {
    const allowed = await hasPermission(
      session.user.id,
      gate.workspace.id,
      "workspace.settings",
    );
    if (!allowed) {
      return {
        response: apiError(req, {
          code: "FORBIDDEN",
          message: "Only owners and managers can change property data keys.",
          status: 403,
        }),
      };
    }
  }
  return { userId: session.user.id, workspaceId: gate.workspace.id };
}

export async function GET(req: NextRequest) {
  try {
    const g = await settingsGate(req, false);
    if ("response" in g) return g.response;
    return NextResponse.json({ data: await listPropertyDataConnections(g.workspaceId) });
  } catch (error) {
    return fromException(req, error, { stage: "property-data-connections:list" });
  }
}

export async function POST(req: NextRequest) {
  try {
    const g = await settingsGate(req, true);
    if ("response" in g) return g.response;
    const body = (await req.json().catch(() => null)) as {
      provider?: unknown;
      apiKey?: unknown;
    } | null;
    if (!isPropertyDataProvider(body?.provider)) {
      return apiError(req, { code: "VALIDATION", message: "provider must be GEOSCAPE or LINZ", status: 400 });
    }
    const apiKey = typeof body?.apiKey === "string" ? body.apiKey.trim() : "";
    if (!apiKey || apiKey.length > 512) {
      return apiError(req, { code: "VALIDATION", message: "Enter the API key from your own account.", status: 400 });
    }
    await savePropertyDataKey({
      workspaceId: g.workspaceId,
      provider: body!.provider as "GEOSCAPE" | "LINZ",
      apiKey,
      userId: g.userId,
    });
    return NextResponse.json({ data: { provider: body!.provider, saved: true } });
  } catch (error) {
    return fromException(req, error, { stage: "property-data-connections:save" });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const g = await settingsGate(req, true);
    if ("response" in g) return g.response;
    const body = (await req.json().catch(() => null)) as { provider?: unknown } | null;
    if (!isPropertyDataProvider(body?.provider)) {
      return apiError(req, { code: "VALIDATION", message: "provider must be GEOSCAPE or LINZ", status: 400 });
    }
    await disablePropertyDataKey(g.workspaceId, body!.provider as "GEOSCAPE" | "LINZ");
    return NextResponse.json({ data: { provider: body!.provider, disabled: true } });
  } catch (error) {
    return fromException(req, error, { stage: "property-data-connections:disable" });
  }
}
