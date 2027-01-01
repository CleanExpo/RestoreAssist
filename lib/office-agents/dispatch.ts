/**
 * The one entry point for running an office-agent tool. FAIL-CLOSED.
 *
 * Same contract as Margot's `dispatchTool` (lib/live-teacher/tools/index.ts),
 * adapted to tools that are business-wide rather than job-scoped:
 *
 *   1. No authenticated user, no tool.
 *   2. A tool runs only for the agent that owns it: the admin agent cannot
 *      call an owner tool, and the reverse.
 *   3. Arguments must be an empty object. A tool that takes no id cannot be
 *      pointed at another business, so any key at all — `workspaceId`,
 *      `userId`, `inspectionId` — is refused before the tool runs.
 *   4. Owner tools read only through `resolveTotalsReach`, computed here from
 *      the caller, which never spans tenants.
 *
 * Every tool is read-only (READ_ONLY_OFFICE_TOOLS lists them all). A write
 * tool added later must not join that list without its own guard.
 */

import { z } from "zod";
import { resolveTotalsReach } from "@/lib/auth/assert-tenancy";
import { ADMIN_TOOLS, type AdminToolName } from "./admin-tools";
import { OWNER_TOOLS, type OwnerToolName, type OwnerReach } from "./owner-tools";
import type { OfficeAgent, OfficeToolContext, OfficeToolResult } from "./types";

export type OfficeToolName = AdminToolName | OwnerToolName;

export const ADMIN_TOOL_NAMES = Object.keys(ADMIN_TOOLS) as AdminToolName[];
export const OWNER_TOOL_NAMES = Object.keys(OWNER_TOOLS) as OwnerToolName[];

export const READ_ONLY_OFFICE_TOOLS: ReadonlySet<OfficeToolName> = new Set([
  ...ADMIN_TOOL_NAMES,
  ...OWNER_TOOL_NAMES,
]);

export const TOOLS_BY_AGENT: Record<OfficeAgent, readonly OfficeToolName[]> = {
  admin: ADMIN_TOOL_NAMES,
  owner: OWNER_TOOL_NAMES,
};

const NO_ARGS = z.object({}).strict();

export class OfficeToolRefusal extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 401 | 403 = 403,
  ) {
    super(message);
    this.name = "OfficeToolRefusal";
  }
}

// One reach lookup per request context, shared by every tool it runs. Keyed by
// the context object itself, so a reach can never be reused for another caller.
const reachCache = new WeakMap<OfficeToolContext, Promise<OwnerReach>>();

function ownerReach(ctx: OfficeToolContext): Promise<OwnerReach> {
  let pending = reachCache.get(ctx);
  if (!pending) {
    pending = computeOwnerReach(ctx);
    reachCache.set(ctx, pending);
    pending.catch(() => reachCache.delete(ctx));
  }
  return pending;
}

async function computeOwnerReach(ctx: OfficeToolContext): Promise<OwnerReach> {
  const [jobs, money] = await Promise.all([
    resolveTotalsReach<object>(ctx.session, "read"),
    resolveTotalsReach<object>(ctx.session, "read-financial"),
  ]);
  if (!jobs.ok) throw new OfficeToolRefusal(jobs.reason, 403);
  if (!money.ok) throw new OfficeToolRefusal(money.reason, 403);
  return { jobs: jobs.data, money: money.data };
}

export async function dispatchOfficeTool(
  agent: OfficeAgent,
  name: string,
  args: unknown,
  ctx: OfficeToolContext | null | undefined,
): Promise<OfficeToolResult> {
  if (!ctx?.userId || ctx.session?.user?.id !== ctx.userId) {
    throw new OfficeToolRefusal(
      `Refusing office tool "${name}" without an authenticated user context`,
      401,
    );
  }
  if (!(TOOLS_BY_AGENT[agent] as readonly string[]).includes(name)) {
    throw new OfficeToolRefusal(
      `Office tool "${name}" is not available to the ${agent} agent`,
      403,
    );
  }
  if (!NO_ARGS.safeParse(args ?? {}).success) {
    throw new OfficeToolRefusal(
      `Office tool "${name}" takes no arguments; its scope comes from the signed-in user`,
      400,
    );
  }
  if (agent === "admin") {
    return ADMIN_TOOLS[name as AdminToolName](ctx);
  }
  const reach = await ownerReach(ctx);
  return OWNER_TOOLS[name as OwnerToolName](ctx, reach);
}

/** Run every tool the agent has. Each failure is reported, not hidden. */
export async function gatherOfficeFacts(
  agent: OfficeAgent,
  ctx: OfficeToolContext,
): Promise<{ results: OfficeToolResult[]; failed: string[] }> {
  const names = TOOLS_BY_AGENT[agent];
  const settled = await Promise.allSettled(
    names.map((name) => dispatchOfficeTool(agent, name, {}, ctx)),
  );
  const results: OfficeToolResult[] = [];
  const failed: string[] = [];
  settled.forEach((s, i) => {
    if (s.status === "fulfilled") results.push(s.value);
    else {
      if (s.reason instanceof OfficeToolRefusal) throw s.reason;
      failed.push(names[i]);
      console.error("[office-agents] tool failed", {
        agent,
        tool: names[i],
        error: s.reason instanceof Error ? s.reason.message : String(s.reason),
      });
    }
  });
  return { results, failed };
}
