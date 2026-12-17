/**
 * Address to building outline: chooses the source, never spends money.
 *
 *   AU job: Geoscape ONLY if this business saved its own Geoscape key;
 *           otherwise OpenStreetMap (free).
 *   NZ job: LINZ ONLY if this business saved its own (free) LINZ key;
 *           otherwise OpenStreetMap (free).
 * If a keyed source finds nothing or fails, it falls back to OpenStreetMap.
 */

import { areaM2, ringToMetres, type MetrePoint } from "./geometry";
import { findGeoscapeOutline, geocodeWithGeoscape } from "./geoscape";
import {
  geocodeWithNominatim,
  publicGeocoderEnabled,
  validDevicePoint,
} from "./geocode";
import { findLinzOutline } from "./linz";
import { osmOverpassSource } from "./osm-overpass";
import type { FoundOutline, OutlineQuery } from "./types";

export interface OutlineLookupInput {
  address: string;
  country: "AU" | "NZ";
  deviceLatitude?: unknown;
  deviceLongitude?: unknown;
  /** Business's own keys, or null. Resolved by the caller from its workspace. */
  geoscapeKey: string | null;
  linzKey: string | null;
}

export interface OutlineLookupResult {
  outline: FoundOutline;
  outlineMetres: MetrePoint[];
  footprintAreaM2: number;
  query: OutlineQuery;
  geocodedBy: "device" | "nominatim" | "geoscape";
  label: string;
}

export type OutlineLookupFailure =
  | { ok: false; reason: "no_location" }
  | { ok: false; reason: "no_building" }
  | { ok: false; reason: "geocoder_off" };

const SOURCE_NAMES: Record<FoundOutline["source"], string> = {
  osm: "OpenStreetMap",
  linz: "LINZ",
  geoscape: "Geoscape",
};

/** "Building outline from OpenStreetMap, 17/12/2026, not surveyed". */
export function outlineLabel(source: FoundOutline["source"], at: Date): string {
  const date = new Intl.DateTimeFormat("en-AU", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone: "Australia/Brisbane",
  }).format(at);
  return `Building outline from ${SOURCE_NAMES[source]}, ${date}, not surveyed`;
}

export async function lookupBuildingOutline(
  input: OutlineLookupInput,
  fetchImpl: typeof fetch = fetch,
  now: Date = new Date(),
): Promise<({ ok: true } & OutlineLookupResult) | OutlineLookupFailure> {
  // 1. Where is the building?
  let point = validDevicePoint(input.deviceLatitude, input.deviceLongitude);
  let geocodedBy: OutlineLookupResult["geocodedBy"] = "device";
  if (!point && input.country === "AU" && input.geoscapeKey) {
    point = await geocodeWithGeoscape(input.geoscapeKey, input.address, fetchImpl);
    geocodedBy = "geoscape";
  }
  if (!point) {
    if (!publicGeocoderEnabled()) return { ok: false, reason: "geocoder_off" };
    point = await geocodeWithNominatim(input.address, input.country, fetchImpl);
    geocodedBy = "nominatim";
  }
  if (!point) return { ok: false, reason: "no_location" };
  const query: OutlineQuery = { ...point, country: input.country };

  // 2. Which outline? Keyed sources only with the business's own key.
  let outline: FoundOutline | null = null;
  try {
    if (input.country === "AU" && input.geoscapeKey) {
      outline = await findGeoscapeOutline(input.geoscapeKey, query, fetchImpl);
    } else if (input.country === "NZ" && input.linzKey) {
      outline = await findLinzOutline(input.linzKey, query, fetchImpl);
    }
  } catch {
    outline = null; // fall through to the free source
  }
  if (!outline) outline = await osmOverpassSource.find(query, fetchImpl);
  if (!outline) return { ok: false, reason: "no_building" };

  const outlineMetres = ringToMetres(outline.ring);
  return {
    ok: true,
    outline,
    outlineMetres,
    footprintAreaM2: areaM2(outlineMetres),
    query,
    geocodedBy,
    label: outlineLabel(outline.source, now),
  };
}
