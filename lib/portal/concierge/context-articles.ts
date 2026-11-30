import type { ConciergePageContext } from "./types";

/** When the query is vague, prefer articles that match the screen the customer is on. */
export function defaultTopicsForPage(
  context: ConciergePageContext,
): Array<"access" | "reports" | "approvals" | "invoices" | "support"> {
  switch (context) {
    case "portal.login":
    case "portal.recovery":
      return ["access", "support"];
    case "portal.help.index":
    case "portal.help":
      return ["access", "support"];
    case "portal.help.article":
      return ["support"];
    case "portal.job":
    case "portal.learn":
      return ["reports", "support", "approvals"];
    case "portal.account":
      return ["reports", "approvals"];
    case "portal.invoice":
      return ["invoices", "support"];
    default:
      return ["access", "support"];
  }
}