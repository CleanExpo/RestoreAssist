/**
 * What a caller who may not see prices is told about client portal links.
 *
 * The client portal shows "Amount owing", so only a caller who may see money
 * can create or be handed a link (D-023, founder ruling 22/11/2026). The rule
 * itself is `assertMoneyViewer` in lib/auth/redact-money.ts; this is only its
 * wording, shared by the routes and the screens.
 */
export const CLIENT_LINK_MANAGERS_ONLY =
  "Only an owner or manager can send a client portal link, because the portal shows prices.";
