/**
 * Free default outline source: OpenStreetMap building ways via the Overpass API.
 *
 * Lawful use: OSM data is ODbL 1.0; a plan redrawn from it is a Produced Work,
 * which needs the attribution "© OpenStreetMap contributors" wherever shown.
 * Public Overpass instances ask for light, identified use, so this runs one
 * small radius query per job, only when a user asks, and the result is stored
 * on the job (never re-queried on page load). A self-hosted client can point
 * OVERPASS_API_URL at its own instance.
 */

import { normaliseRing, pickBuilding, type LonLat } from "./geometry";
import {
  OSM_ATTRIBUTION,
  OSM_LICENCE,
  type FoundOutline,
  type OutlineQuery,
  type OutlineSourceClient,
} from "./types";
import { readEnv } from "@/lib/env";

export const DEFAULT_OVERPASS_URL = "https://overpass-api.de/api/interpreter";
const RADIUS_M = 40;
const TIMEOUT_MS = 20_000;
export const OUTLINE_USER_AGENT =
  "RestoreAssist/1.0 (job address lookup; support@restoreassist.app)";

export function overpassQuery(q: OutlineQuery, radiusM = RADIUS_M): string {
  const lat = q.latitude.toFixed(7);
  const lon = q.longitude.toFixed(7);
  return `[out:json][timeout:15];way["building"](around:${radiusM},${lat},${lon});out tags geom;`;
}

interface OverpassWay {
  type: string;
  id: number;
  tags?: Record<string, string>;
  geometry?: { lat: number; lon: number }[];
}

/** Parse an Overpass response and pick the building at the query point. */
export function parseOverpass(
  body: unknown,
  q: OutlineQuery,
): FoundOutline | null {
  const elements = (body as { elements?: OverpassWay[] } | null)?.elements;
  if (!Array.isArray(elements)) return null;
  const ways = elements
    .filter((e) => e?.type === "way" && Array.isArray(e.geometry))
    .map((e) => ({
      way: e,
      ring: normaliseRing(e.geometry!.map((g) => [g.lon, g.lat] as LonLat)),
    }))
    .filter((w): w is { way: OverpassWay; ring: LonLat[] } => w.ring !== null);
  const idx = pickBuilding(
    [q.longitude, q.latitude],
    ways.map((w) => w.ring),
    RADIUS_M,
  );
  if (idx === null) return null;
  const { way, ring } = ways[idx];
  const levels = Number.parseInt(way.tags?.["building:levels"] ?? "", 10);
  const height = Number.parseFloat(way.tags?.height ?? "");
  return {
    source: "osm",
    sourceFeatureId: `way/${way.id}`,
    ring,
    attribution: OSM_ATTRIBUTION,
    licence: OSM_LICENCE,
    // Only when a mapper recorded it; otherwise the technician sets storeys.
    estimatedFloors: Number.isInteger(levels) && levels > 0 ? levels : null,
    roofHeightM: Number.isFinite(height) && height > 0 ? height : null,
    eaveHeightM: null,
    roofShape: way.tags?.["roof:shape"] ?? null,
  };
}

export const osmOverpassSource: OutlineSourceClient = {
  id: "osm",
  async find(q, fetchImpl = fetch) {
    const url = readEnv("OVERPASS_API_URL")?.trim() || DEFAULT_OVERPASS_URL;
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": OUTLINE_USER_AGENT,
        Accept: "application/json",
      },
      body: `data=${encodeURIComponent(overpassQuery(q))}`,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`OpenStreetMap lookup failed (HTTP ${res.status})`);
    }
    return parseOverpass(await res.json(), q);
  },
};
