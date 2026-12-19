/**
 * Free geocoding for the outline lookup.
 *
 * Order: (1) the device's own location, when the technician is on site and
 * taps "Use my location" — no third party involved; (2) Nominatim
 * (OpenStreetMap), free under its usage policy
 * (operations.osmfoundation.org/policies/nominatim): at most one request a
 * second across the whole app, an identifying User-Agent, results cached (the
 * job stores the point it used), OSM attribution shown, no autocomplete or
 * bulk use, and the ability to switch it off without a release
 * (PUBLIC_GEOCODER_ENABLED=false). A self-hosted client can point NOMINATIM_URL
 * at its own instance. Only the street address is sent: never the customer's
 * name, phone or email.
 */

import { OUTLINE_USER_AGENT } from "./osm-overpass";
import { readEnv } from "@/lib/env";

export const DEFAULT_NOMINATIM_URL = "https://nominatim.openstreetmap.org";

export function publicGeocoderEnabled(
  env: { PUBLIC_GEOCODER_ENABLED?: string } = {
    PUBLIC_GEOCODER_ENABLED: readEnv("PUBLIC_GEOCODER_ENABLED"),
  },
): boolean {
  const raw = env.PUBLIC_GEOCODER_ENABLED?.trim().toLowerCase();
  return !(raw === "false" || raw === "0" || raw === "off");
}

export function nominatimSearchUrl(
  address: string,
  country: "AU" | "NZ",
  base = readEnv("NOMINATIM_URL")?.trim() || DEFAULT_NOMINATIM_URL,
): string {
  const url = new URL("/search", base);
  url.searchParams.set("q", address);
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("limit", "1");
  url.searchParams.set("countrycodes", country.toLowerCase());
  return url.toString();
}

export function parseNominatim(
  body: unknown,
): { latitude: number; longitude: number } | null {
  const first = Array.isArray(body) ? body[0] : null;
  const lat = Number.parseFloat(first?.lat);
  const lon = Number.parseFloat(first?.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return { latitude: lat, longitude: lon };
}

export async function geocodeWithNominatim(
  address: string,
  country: "AU" | "NZ",
  fetchImpl: typeof fetch = fetch,
): Promise<{ latitude: number; longitude: number } | null> {
  const res = await fetchImpl(nominatimSearchUrl(address, country), {
    headers: { "User-Agent": OUTLINE_USER_AGENT, Accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) return null;
  return parseNominatim(await res.json());
}

/** A device location is usable only if it is a real point inside AU/NZ bounds. */
export function validDevicePoint(
  lat: unknown,
  lon: unknown,
): { latitude: number; longitude: number } | null {
  const latitude = typeof lat === "number" ? lat : Number.NaN;
  const longitude = typeof lon === "number" ? lon : Number.NaN;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  // AU/NZ plus outlying territories, generously.
  if (latitude > -9 || latitude < -56 || longitude < 96 || longitude > 179.99) {
    return null;
  }
  return { latitude, longitude };
}
