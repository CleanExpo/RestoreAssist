/**
 * Office agents (founder, 17/12/2026): an admin agent for setup and
 * configuration, and a business owner agent for the CRM view of the business.
 * They sit beside Margot (lib/live-teacher), which is site-facing.
 *
 * Phase 1 is read-only. No tool takes an id from the model: every tool takes
 * an empty argument object, and the scope it reads comes from the
 * authenticated, database-validated caller. A model cannot point a tool at
 * another business because there is nothing to point with.
 */

import type { SessionLike } from "@/lib/auth/assert-tenancy";

export type OfficeAgent = "admin" | "owner";

/** Built by the route from a DB-validated ADMIN, never from request input. */
export interface OfficeToolContext {
  userId: string;
  /** User.organizationId as read from the database (null for a sole trader). */
  organizationId: string | null;
  /** Session shape the tenancy helpers take; role is the DB-validated role. */
  session: SessionLike;
  /** Injected for tests; defaults to the current time. */
  now?: Date;
}

export type ItemStatus = "done" | "missing" | "attention";

/** One line of the admin checklist: what it is, where it stands, where to fix it. */
export interface SetupItem {
  key: string;
  label: string;
  status: ItemStatus;
  next?: string;
  href: string;
}

export interface OfficeToolResult {
  tool: string;
  /** Plain facts the agent may answer from. Nothing outside these is true for it. */
  facts: Record<string, unknown>;
  /** Questions this tool cannot answer because the data is not recorded. */
  gaps?: string[];
}
