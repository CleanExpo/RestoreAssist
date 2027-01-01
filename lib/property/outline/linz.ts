/**
 * Optional NZ source: LINZ NZ Building Outlines (layer 101290), CC BY 4.0.
 * Free, but LINZ requires an API key, so it runs only when the business adds
 * its own (free) LINZ Data Service key. Without one, NZ jobs use OpenStreetMap.
 */

import { normaliseRing, pickBuilding, type LonLat } from "./geometry";
import {
  LINZ_ATTRIBUTION,
  LINZ_LICENCE,
  type FoundOutline,
  type OutlineQuery,
} from "./types";

export const LINZ_LAYER = "layer-101290";
const BOX_DEG = 0.0004; // about 40 m

export function linzWfsUrl(apiKey: string, q: OutlineQuery): string {
  // GeoJSON is always [lon, lat]; the bbox uses the CRS84 axis order to match.
  const bbox = [
    q.longitude - BOX_DEG,
    q.latitude - BOX_DEG,
    q.longitude + BOX_DEG,
    q.latitude + BOX_DEG,
  ]
    .map((n) => n.toFixed(7))
    .join(",");
  const params = new URLSearchParams({
    service: "WFS",
    version: "2.0.0",
    request: "GetFeature",
    typeNames: LINZ_LAYER,
    outputFormat: "json",
    srsName: "urn:ogc:def:crs:OGC:1.3:CRS84",
    bbox: `${bbox},urn:ogc:def:crs:OGC:1.3:CRS84`,
    count: "20",
  });
  return `https://data.linz.govt.nz/services;key=${encodeURIComponent(apiKey)}/wfs?${params}`;
}

interface GeoJsonFeature {
  id?: string | number;
  geometry?: { type: string; coordinates: unknown };
}

/** Outer ring of a Polygon or the first polygon of a MultiPolygon. */
export function outerRing(geometry: GeoJsonFeature["geometry"]): LonLat[] | null {
  if (!geometry) return null;
  const c = geometry.coordinates as unknown[];
  const raw =
    geometry.type === "Polygon"
      ? (c?.[0] as number[][])
      : geometry.type === "MultiPolygon"
        ? ((c?.[0] as unknown[])?.[0] as number[][])
        : null;
  if (!Array.isArray(raw)) return null;
  return normaliseRing(raw.map((p) => [p[0], p[1]] as LonLat));
}

export function parseLinz(body: unknown, q: OutlineQuery): FoundOutline | null {
  const features = (body as { features?: GeoJsonFeature[] } | null)?.features;
  if (!Array.isArray(features)) return null;
  const rings = features
    .map((f) => ({ f, ring: outerRing(f.geometry) }))
    .filter((x): x is { f: GeoJsonFeature; ring: LonLat[] } => x.ring !== null);
  const idx = pickBuilding([q.longitude, q.latitude], rings.map((r) => r.ring));
  if (idx === null) return null;
  return {
    source: "linz",
    sourceFeatureId: rings[idx].f.id != null ? String(rings[idx].f.id) : null,
    ring: rings[idx].ring,
    attribution: LINZ_ATTRIBUTION,
    licence: LINZ_LICENCE,
    estimatedFloors: null,
    roofHeightM: null,
    eaveHeightM: null,
    roofShape: null,
  };
}

export async function findLinzOutline(
  apiKey: string,
  q: OutlineQuery,
  fetchImpl: typeof fetch = fetch,
): Promise<FoundOutline | null> {
  const res = await fetchImpl(linzWfsUrl(apiKey, q), {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`LINZ lookup failed (HTTP ${res.status})`);
  return parseLinz(await res.json(), q);
}
