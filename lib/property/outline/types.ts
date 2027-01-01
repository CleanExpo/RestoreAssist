import type { LonLat } from "./geometry";

/** Where an outline came from. OSM is the free default; the others need the business's own key. */
export type OutlineSource = "osm" | "linz" | "geoscape";

export interface OutlineQuery {
  latitude: number;
  longitude: number;
  country: "AU" | "NZ";
}

export interface FoundOutline {
  source: OutlineSource;
  sourceFeatureId: string | null;
  ring: LonLat[];
  /** Shown on the job and the plan wherever the outline is used. */
  attribution: string;
  licence: string;
  estimatedFloors: number | null;
  roofHeightM: number | null;
  eaveHeightM: number | null;
  roofShape: string | null;
}

export interface OutlineSourceClient {
  readonly id: OutlineSource;
  find(query: OutlineQuery, fetchImpl?: typeof fetch): Promise<FoundOutline | null>;
}

/** Licence facts, each from the publisher's own page (checked 17/12/2026). */
export const OSM_ATTRIBUTION = "© OpenStreetMap contributors";
export const OSM_LICENCE = "ODbL 1.0 (opendatacommons.org/licenses/odbl)";
export const LINZ_ATTRIBUTION =
  "Sourced from the LINZ Data Service: NZ Building Outlines";
export const LINZ_LICENCE = "CC BY 4.0";
export const GEOSCAPE_ATTRIBUTION = "Geoscape Buildings © Geoscape Australia";
export const GEOSCAPE_LICENCE = "Geoscape licence (the business's own account)";
