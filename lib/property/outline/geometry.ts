/**
 * Pure geometry for building outlines (address to layout, 17/12/2026).
 *
 * Outlines arrive as WGS84 rings of [longitude, latitude]. The sketch works in
 * metres, so a ring is projected to a local east/north plane centred on its own
 * centroid (equirectangular; error is well under 1% at house scale).
 */

export type LonLat = [number, number];
export interface MetrePoint {
  x: number;
  y: number;
}

const EARTH_RADIUS_M = 6_371_008.8;
const toRad = (d: number) => (d * Math.PI) / 180;

/** Drop a closing vertex that repeats the first, and reject degenerate rings. */
export function normaliseRing(ring: LonLat[]): LonLat[] | null {
  const pts = ring.filter(
    (p) =>
      Array.isArray(p) &&
      Number.isFinite(p[0]) &&
      Number.isFinite(p[1]) &&
      Math.abs(p[0]) <= 180 &&
      Math.abs(p[1]) <= 90,
  );
  if (pts.length > 1) {
    const [a, b] = [pts[0], pts[pts.length - 1]];
    if (a[0] === b[0] && a[1] === b[1]) pts.pop();
  }
  return pts.length >= 3 ? pts : null;
}

/** Ray-casting point-in-polygon on lon/lat. */
export function pointInRing(point: LonLat, ring: LonLat[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const crosses =
      yi > point[1] !== yj > point[1] &&
      point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi || 1e-12) + xi;
    if (crosses) inside = !inside;
  }
  return inside;
}

export function ringCentroid(ring: LonLat[]): LonLat {
  const n = ring.length;
  const sum = ring.reduce((acc, p) => [acc[0] + p[0], acc[1] + p[1]], [0, 0]);
  return [sum[0] / n, sum[1] / n];
}

/** Project a ring to metres east (x) / north (y) of an origin. */
export function ringToMetres(ring: LonLat[], origin = ringCentroid(ring)): MetrePoint[] {
  const cosLat = Math.cos(toRad(origin[1]));
  return ring.map(([lon, lat]) => ({
    x: round2(toRad(lon - origin[0]) * EARTH_RADIUS_M * cosLat),
    y: round2(toRad(lat - origin[1]) * EARTH_RADIUS_M),
  }));
}

/** Shoelace area of a metre ring, square metres. */
export function areaM2(points: MetrePoint[]): number {
  let twice = 0;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    twice += points[j].x * points[i].y - points[i].x * points[j].y;
  }
  return Math.round(Math.abs(twice / 2) * 10) / 10;
}

/** Distance in metres from a point to a ring's centroid. */
export function distanceToRingM(point: LonLat, ring: LonLat[]): number {
  const [m] = ringToMetres([ringCentroid(ring)], point);
  return Math.hypot(m.x, m.y);
}

/**
 * Pick the building for an address point: the outline that contains the point,
 * else the nearest within `maxDistanceM`. Returns the index, or null.
 */
export function pickBuilding(
  point: LonLat,
  rings: LonLat[][],
  maxDistanceM = 40,
): number | null {
  const containing = rings.findIndex((r) => pointInRing(point, r));
  if (containing >= 0) return containing;
  let best: number | null = null;
  let bestD = Infinity;
  rings.forEach((r, i) => {
    const d = distanceToRingM(point, r);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  });
  return best !== null && bestD <= maxDistanceM ? best : null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
