/**
 * RA-6848 [C2] — legal kill-switch for the URL floor-plan import path.
 *
 * This is the release control for RA-6850 [C4]: AU IP counsel must sign off
 * before URL import is exposed to users. It is deliberately INDEPENDENT of the
 * RA-6922 billing entitlement (`hasFloorPlanUnderlay`) — billing decides *who*
 * pays for the feature; this flag decides whether it is legally cleared to run
 * at all. Both must be open before URL import reaches a user.
 *
 * Defaults OFF. Only an explicit truthy env value opens it. Client-readable, so
 * it is a `NEXT_PUBLIC_` variable (inlined at build time). The upload path
 * (C3) is not gated here — only the URL scrape path, which is the one counsel
 * flagged for source-ToS/scraping risk.
 */

/**
 * RA-8845 — whether a fetched listing plan can actually be saved.
 *
 * The save route (`app/api/inspections/[id]/sketches/underlay/route.ts`, its
 * `source === "url"` branch) refuses every fetched plan with 409: it has no
 * code that fetches, stores or attests a listing image. While that is true,
 * the listing import must not read as on, whatever the env switch says, or
 * the Floor Plan Underlay pack is advertised and sold for a feature that
 * cannot complete.
 *
 * Set this to `true` only in the same commit that builds that branch. The
 * route test pins it to the route's real behaviour, so flipping it alone, or
 * building the branch without flipping it, fails the suite.
 */
export const UNDERLAY_URL_SAVE_BUILT: boolean = false;

/** The env switch alone: true only for an explicit 1 / true / on. */
export function parseUnderlayUrlImportEnv(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true" || v === "on";
}

/**
 * Whether the listing (URL) floor-plan import is on: the save path exists AND
 * the legal env switch is open. Every consumer (listing search, its health
 * check, the sketch screen, the pack card, checkout and the pricing page) asks
 * this one function.
 *
 * It takes no argument on purpose: a parameter, even an optional one, would let
 * a caller pass its own value for the legal switch and open the import with
 * the env off. Tests of the parser call `parseUnderlayUrlImportEnv` directly.
 */
export function isUnderlayUrlImportEnabled(): boolean {
  return (
    UNDERLAY_URL_SAVE_BUILT &&
    parseUnderlayUrlImportEnv(process.env.NEXT_PUBLIC_UNDERLAY_URL_IMPORT)
  );
}

/**
 * Compile-time guard (checked by `npm run type-check`): adding any parameter to
 * the gate, optional or not, turns this assignment into a type error.
 */
type GateTakesNoArguments =
  Parameters<typeof isUnderlayUrlImportEnabled> extends [] ? true : never;
export const _UNDERLAY_GATE_TAKES_NO_ARGUMENTS: GateTakesNoArguments = true;
