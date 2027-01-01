/**
 * OPTIONAL source: Geoscape Buildings, on the business's OWN Geoscape account.
 * Off by default and never called without that business's key: RestoreAssist
 * pays nothing. Endpoints from api-docs.geoscape.com.au (Buildings and
 * Addresses quickstarts, checked 17/12/2026):
 *   GET https://api.psma.com.au/v2/buildings/findByPoint?latitude&longitude&radius&limit
 *   GET https://api.psma.com.au/v2/buildings/{buildingPid}?additionalProperties=height,roof
 *   GET https://api.psma.com.au/v2/addresses/geocoder?address&matchType=address&maxResults=1
 * Auth: `Authorization: <consumer key>` with no Bearer prefix.
 */

import { pickBuilding, type LonLat } from "./geometry";
import { outerRing } from "./linz";
import {
  GEOSCAPE_ATTRIBUTION,
  GEOSCAPE_LICENCE,
  type FoundOutline,
  type OutlineQuery,
} from "./types";

export const GEOSCAPE_BASE = "https://api.psma.com.au";

function headers(apiKey: string, accept = "application/json") {
  return { Authorization: apiKey, Accept: accept };
}

interface BuildingFeature {
  id?: string;
  properties?: {
    buildingPid?: string;
    height?: { roofHeight?: number; eaveHeight?: number; estimatedFloors?: number };
    roof?: { roofShape?: string };
  };
  geometry?: { type: string; coordinates: unknown };
}

const num = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;

export function parseGeoscapeBuilding(
  feature: BuildingFeature,
): Omit<FoundOutline, "ring"> & { ring: LonLat[] | null } {
  const h = feature.properties?.height;
  const floors = num(h?.estimatedFloors);
  return {
    source: "geoscape",
    sourceFeatureId: feature.properties?.buildingPid ?? feature.id ?? null,
    ring: outerRing(feature.geometry),
    attribution: GEOSCAPE_ATTRIBUTION,
    licence: GEOSCAPE_LICENCE,
    estimatedFloors: floors !== null ? Math.round(floors) : null,
    roofHeightM: num(h?.roofHeight),
    eaveHeightM: num(h?.eaveHeight),
    roofShape: feature.properties?.roof?.roofShape ?? null,
  };
}

export async function findGeoscapeOutline(
  apiKey: string,
  q: OutlineQuery,
  fetchImpl: typeof fetch = fetch,
): Promise<FoundOutline | null> {
  if (!apiKey.trim()) throw new Error("Geoscape needs the business's own key");
  const find = new URL(`${GEOSCAPE_BASE}/v2/buildings/findByPoint`);
  find.searchParams.set("latitude", q.latitude.toFixed(7));
  find.searchParams.set("longitude", q.longitude.toFixed(7));
  find.searchParams.set("radius", "40");
  find.searchParams.set("limit", "10");
  const res = await fetchImpl(find, {
    headers: headers(apiKey),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Geoscape lookup failed (HTTP ${res.status})`);
  const features =
    ((await res.json()) as { features?: BuildingFeature[] })?.features ?? [];
  const parsed = features
    .map(parseGeoscapeBuilding)
    .filter((p): p is FoundOutline => p.ring !== null);
  const idx = pickBuilding([q.longitude, q.latitude], parsed.map((p) => p.ring));
  if (idx === null) return null;
  const chosen = parsed[idx];

  // Heights and roof are premium extras on the building record.
  if (chosen.sourceFeatureId) {
    const detail = await fetchImpl(
      `${GEOSCAPE_BASE}/v2/buildings/${encodeURIComponent(chosen.sourceFeatureId)}?additionalProperties=height,roof`,
      { headers: headers(apiKey), signal: AbortSignal.timeout(20_000) },
    );
    if (detail.ok) {
      const full = parseGeoscapeBuilding((await detail.json()) as BuildingFeature);
      return { ...chosen, ...full, ring: full.ring ?? chosen.ring };
    }
  }
  return chosen;
}

/** Geocode on the business's own Geoscape key (used only when Geoscape is on). */
export async function geocodeWithGeoscape(
  apiKey: string,
  address: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ latitude: number; longitude: number } | null> {
  const url = new URL(`${GEOSCAPE_BASE}/v2/addresses/geocoder`);
  url.searchParams.set("address", address);
  url.searchParams.set("matchType", "address");
  url.searchParams.set("maxResults", "1");
  const res = await fetchImpl(url, {
    headers: headers(apiKey, "application/geo+json"),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) return null;
  const coords = ((await res.json()) as {
    features?: { geometry?: { coordinates?: number[] } }[];
  })?.features?.[0]?.geometry?.coordinates;
  if (!coords || !Number.isFinite(coords[0]) || !Number.isFinite(coords[1])) return null;
  return { longitude: coords[0], latitude: coords[1] };
}

