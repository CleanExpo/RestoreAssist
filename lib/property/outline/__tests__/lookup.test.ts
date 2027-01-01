import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { areaM2, pickBuilding, ringToMetres, type LonLat } from "../geometry";
import { parseOverpass } from "../osm-overpass";
import { parseLinz, linzWfsUrl } from "../linz";
import { lookupBuildingOutline, outlineLabel } from "../lookup";
import { OSM_ATTRIBUTION } from "../types";

// A ~10 m x 10 m house around (153.0, -27.5) and a neighbour 30 m east.
const LON = 153.0;
const LAT = -27.5;
const d = 0.00005; // ~5 m
const house: LonLat[] = [
  [LON - d, LAT - d],
  [LON + d, LAT - d],
  [LON + d, LAT + d],
  [LON - d, LAT + d],
];
const neighbour: LonLat[] = house.map(([x, y]) => [x + 0.0003, y]);
const toGeom = (r: LonLat[]) => [...r, r[0]].map(([lon, lat]) => ({ lat, lon }));

const overpassBody = {
  elements: [
    { type: "way", id: 2, tags: { building: "yes" }, geometry: toGeom(neighbour) },
    { type: "way", id: 1, tags: { building: "house", "building:levels": "2" }, geometry: toGeom(house) },
  ],
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("geometry", () => {
  it("measures a 10 m square at about 100 m²", () => {
    const area = areaM2(ringToMetres(house));
    expect(area).toBeGreaterThan(95);
    expect(area).toBeLessThan(115);
  });

  it("picks the building containing the point, not the nearest other one", () => {
    expect(pickBuilding([LON, LAT], [neighbour, house])).toBe(1);
  });

  it("picks nothing when every building is far away", () => {
    expect(pickBuilding([LON + 0.01, LAT], [house], 40)).toBeNull();
  });
});

describe("OpenStreetMap source", () => {
  it("returns the house at the address with ODbL attribution and mapped levels", () => {
    const out = parseOverpass(overpassBody, { latitude: LAT, longitude: LON, country: "AU" });
    expect(out?.sourceFeatureId).toBe("way/1");
    expect(out?.attribution).toBe(OSM_ATTRIBUTION);
    expect(out?.licence).toMatch(/ODbL/);
    expect(out?.estimatedFloors).toBe(2);
  });
});

describe("LINZ source", () => {
  it("parses a GeoJSON polygon and credits LINZ (CC BY 4.0)", () => {
    const body = {
      features: [
        { id: "b.7", geometry: { type: "Polygon", coordinates: [[...house, house[0]]] } },
      ],
    };
    const out = parseLinz(body, { latitude: LAT, longitude: LON, country: "NZ" });
    expect(out?.sourceFeatureId).toBe("b.7");
    expect(out?.licence).toBe("CC BY 4.0");
    expect(out?.attribution).toMatch(/LINZ/);
  });

  it("puts the key in the LINZ services path and asks for layer 101290", () => {
    const url = linzWfsUrl("k123", { latitude: -41.3, longitude: 174.8, country: "NZ" });
    expect(url).toContain("services;key=k123/wfs");
    expect(url).toContain("typeNames=layer-101290");
  });
});

describe("lookupBuildingOutline: free by default", () => {
  const prev = process.env.PUBLIC_GEOCODER_ENABLED;
  beforeEach(() => {
    delete process.env.PUBLIC_GEOCODER_ENABLED;
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.PUBLIC_GEOCODER_ENABLED;
    else process.env.PUBLIC_GEOCODER_ENABLED = prev;
  });

  function routedFetch() {
    return vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("nominatim")) return jsonResponse([{ lat: String(LAT), lon: String(LON) }]);
      if (url.includes("overpass")) return jsonResponse(overpassBody);
      if (url.includes("psma.com.au/v2/buildings/findByPoint")) {
        return jsonResponse({
          features: [
            {
              properties: { buildingPid: "BLD1" },
              geometry: { type: "Polygon", coordinates: [[...house, house[0]]] },
            },
          ],
        });
      }
      if (url.includes("psma.com.au/v2/buildings/BLD1")) {
        return jsonResponse({
          properties: {
            buildingPid: "BLD1",
            height: { roofHeight: 7.4, eaveHeight: 5.1, estimatedFloors: 2 },
            roof: { roofShape: "Hipped" },
          },
          geometry: { type: "Polygon", coordinates: [[...house, house[0]]] },
        });
      }
      if (url.includes("psma.com.au/v2/addresses/geocoder")) {
        return jsonResponse({ features: [{ geometry: { coordinates: [LON, LAT] } }] });
      }
      return jsonResponse({}, 404);
    });
  }

  it("with no keys, uses OpenStreetMap and never calls a paid source", async () => {
    const f = routedFetch();
    const res = await lookupBuildingOutline(
      { address: "1 Test St Brisbane 4000", country: "AU", geoscapeKey: null, linzKey: null },
      f as unknown as typeof fetch,
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.outline.source).toBe("osm");
      expect(res.label).toMatch(/OpenStreetMap, .*not surveyed$/);
      expect(res.outline.attribution).toBe(OSM_ATTRIBUTION);
    }
    const urls = f.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes("psma.com.au"))).toBe(false);
    expect(urls.some((u) => u.includes("data.linz.govt.nz"))).toBe(false);
  });

  it("uses the device location when given, without any geocoder", async () => {
    const f = routedFetch();
    const res = await lookupBuildingOutline(
      {
        address: "ignored",
        country: "AU",
        deviceLatitude: LAT,
        deviceLongitude: LON,
        geoscapeKey: null,
        linzKey: null,
      },
      f as unknown as typeof fetch,
    );
    expect(res.ok && res.geocodedBy).toBe("device");
    expect(f.mock.calls.some((c) => String(c[0]).includes("nominatim"))).toBe(false);
  });

  it("refuses rather than geocoding when the public geocoder is switched off", async () => {
    process.env.PUBLIC_GEOCODER_ENABLED = "false";
    const f = routedFetch();
    const res = await lookupBuildingOutline(
      { address: "1 Test St", country: "AU", geoscapeKey: null, linzKey: null },
      f as unknown as typeof fetch,
    );
    expect(res).toEqual({ ok: false, reason: "geocoder_off" });
    expect(f).not.toHaveBeenCalled();
  });

  it("uses Geoscape only with the business's own key, sent as Authorization", async () => {
    const f = routedFetch();
    const res = await lookupBuildingOutline(
      { address: "1 Test St", country: "AU", geoscapeKey: "biz-own-key", linzKey: null },
      f as unknown as typeof fetch,
    );
    expect(res.ok && res.outline.source).toBe("geoscape");
    expect(res.ok && res.outline.estimatedFloors).toBe(2);
    expect(res.ok && res.outline.roofHeightM).toBe(7.4);
    const psmaCall = f.mock.calls.find((c) => String(c[0]).includes("findByPoint"));
    expect((psmaCall?.[1] as RequestInit).headers).toMatchObject({ Authorization: "biz-own-key" });
  });

  it("never uses a Geoscape key on a New Zealand job", async () => {
    const f = routedFetch();
    await lookupBuildingOutline(
      { address: "1 Test St Wellington", country: "NZ", geoscapeKey: "biz-own-key", linzKey: null },
      f as unknown as typeof fetch,
    );
    expect(f.mock.calls.some((c) => String(c[0]).includes("psma.com.au"))).toBe(false);
  });

  it("dates the label in Brisbane time", () => {
    expect(outlineLabel("linz", new Date("2026-12-17T20:00:00Z"))).toBe(
      "Building outline from LINZ, 18/12/2026, not surveyed",
    );
  });
});
