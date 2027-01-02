import { describe, expect, it } from "vitest";
import { buildScopeExport, type ScopeMaterialInfo } from "../scope-contract";
import { buildScopeNarrative } from "../scope-narrative";

const MATERIALS: ScopeMaterialInfo[] = [
  {
    slug: "fibro",
    name: "Fibro (fibrous-cement / AC sheet)",
    isPotentialAcm: true,
  },
];

const FLOOR = {
  label: "Ground Floor",
  fabricJson: {
    objects: [
      {
        type: "polygon",
        stroke: "#3b82f6",
        points: [
          { x: 0, y: 0 },
          { x: 300, y: 0 },
          { x: 300, y: 400 },
          { x: 0, y: 400 },
        ],
        data: {
          type: "room",
          material: "fibro",
          label: "Bathroom",
          waterCategory: "cat3",
          provenance: "operator_measured",
        },
      },
    ],
  },
};

const auScope = buildScopeExport({
  floors: [FLOOR],
  materials: MATERIALS,
  propertyAddress: "1 Test St, Brisbane",
  reportNumber: "RA-0001",
  moisturePins: [{ wme: 30, material: "timber_floor" }],
});

describe("buildScopeNarrative (AU)", () => {
  const md = buildScopeNarrative(auScope);

  it("renders a titled S500 scope-of-works grounded in contract data", () => {
    expect(md).toContain("# Scope of Works");
    expect(md).toContain("1 Test St, Brisbane");
    expect(md).toContain("RA-0001");
    expect(md).toContain("AS-IICRC S500:2025");
  });

  it("lists affected areas with metric areas + materials", () => {
    expect(md).toContain("Bathroom");
    expect(md).toContain("12"); // m²
    expect(md.toLowerCase()).toContain("fibro");
    expect(md).toContain("Total floor area");
  });

  it("surfaces the WHS suspected-ACM block", () => {
    expect(md).toMatch(/suspected asbestos|ACM/i);
    expect(md).toMatch(/WHS pathway/i);
  });

  it("includes the S500 drying scope with dry/not-dry status", () => {
    expect(md).toMatch(/NOT YET DRY/);
  });

  it("includes the AU NCC reinstatement references", () => {
    expect(md).toContain("NCC 2022");
  });

  it("includes the S500 water category + its required scope", () => {
    expect(md).toContain("Water category");
    expect(md).toContain("Category 3");
    expect(md.toLowerCase()).toContain("respirator");
    expect(md).toContain("Containment required: yes");
  });

  it("includes the S500 drying-equipment recommendation", () => {
    expect(md).toContain("Drying equipment");
    expect(md).toMatch(/Dehumidifiers: \d+/);
    expect(md).toMatch(/Air movers: \d+/);
  });

  /**
   * The narrative is what a technician and an adjuster actually read. On a mould
   * job the SEQUENCE is the safety rule, so a narrative that flattened the
   * phases into one equipment list would read as a plain count and lose it.
   */
  it("leads with the mould gate and keeps the phases apart", () => {
    const mouldy = buildScopeNarrative(
      buildScopeExport({
        floors: [FLOOR],
        materials: MATERIALS,
        mouldActive: true,
      }),
    );

    expect(mouldy).toContain("**Active mould on this job.**");
    expect(mouldy).toMatch(/aerosolises spores/);
    expect(mouldy).toContain("### Phase 1");
    expect(mouldy).toContain("### Phase 2");
    expect(mouldy).toMatch(
      /### Phase 1[\s\S]*?- Air movers: 0 \(NONE this phase/,
    );
    // They are withheld, not removed: Phase 2 has them once cleared.
    expect(mouldy).toMatch(/### Phase 2[\s\S]*?- Air movers: [1-9]/);
  });

  it("says out loud when the power budget was never measured", () => {
    expect(md).toContain("**ASSUMED**");
    expect(buildScopeNarrative(
      buildScopeExport({
        floors: [FLOOR],
        materials: MATERIALS,
        powerAssessment: { circuits: 4, circuitRatingA: 20 },
      }),
    )).not.toContain("**ASSUMED**");
  });

  it("does not invent equipment for a scope with no rooms", () => {
    const empty = buildScopeNarrative(
      buildScopeExport({ floors: [], materials: MATERIALS }),
    );
    expect(empty).toContain("No affected floor area recorded");
    expect(empty).not.toMatch(/- Dehumidifiers: \d/);
  });

  it("does not reference any foreign estimating format", () => {
    expect(md.toLowerCase()).not.toMatch(/xactimate|symbility|cotality|esx/);
  });
});

describe("buildScopeNarrative (NZ)", () => {
  it("renders the NHCover routing instead of NCC", () => {
    const nzScope = buildScopeExport({
      floors: [FLOOR],
      materials: MATERIALS,
      country: "NZ",
      nhCause: "flood",
    });
    const md = buildScopeNarrative(nzScope);
    expect(md).toContain("Reference standard: IICRC S500");
    expect(md).toContain("Drying equipment (IICRC S500 §6)");
    expect(md).toContain("IICRC S500 §12.5");
    expect(md).not.toMatch(/AS-IICRC|S500[:-]\d{4}/);
    expect(md).toContain("NHCover");
    expect(md).toContain("NZ$300,000");
    expect(md).not.toContain("NCC 2022");
  });
});

// RA-7640 — a room flagged by photo AI or an accepted voice note keeps its
// asbestos flag in the structured scope and the narrative, whatever material
// it carries now.
describe("buildScopeExport + buildScopeNarrative — raise-only ACM latches (RA-7640)", () => {
  const LATCH_MATERIALS: ScopeMaterialInfo[] = [
    ...MATERIALS,
    { slug: "timber-framing", name: "Timber framing", isPotentialAcm: false },
  ];
  const floorWith = (extra: Record<string, unknown>) => ({
    label: "Ground Floor",
    fabricJson: {
      objects: [
        {
          ...FLOOR.fabricJson.objects[0],
          data: {
            type: "room",
            material: "timber-framing",
            label: "Laundry",
            provenance: "operator_measured",
            ...extra,
          },
        },
      ],
    },
  });

  it("keeps the voice-raised flag after the material changes to non-ACM", () => {
    const scope = buildScopeExport({
      floors: [floorWith({ voiceRaisedAcm: true })],
      materials: LATCH_MATERIALS,
    });
    expect(scope.compliance.acmElements).toEqual(["Laundry"]);
    const md = buildScopeNarrative(scope);
    expect(md).toContain("- Laundry: 12.0 m² — Timber framing — SUSPECTED ASBESTOS (ACM)");
    expect(md).toContain("Suspected asbestos-containing material (ACM) in: Laundry.");
  });

  it("keeps the photo-AI flag, which is job-wide", () => {
    const scope = buildScopeExport({
      floors: [floorWith({})],
      materials: LATCH_MATERIALS,
      aiRaisedAcm: true,
    });
    expect(scope.compliance.acmElements).toEqual(["Laundry"]);
    expect(buildScopeNarrative(scope)).toContain("SUSPECTED ASBESTOS (ACM)");
  });

  it("shows no flag for a non-ACM room with neither latch", () => {
    const scope = buildScopeExport({
      floors: [floorWith({})],
      materials: LATCH_MATERIALS,
    });
    expect(scope.compliance.acmElements).toEqual([]);
    const md = buildScopeNarrative(scope);
    expect(md).not.toContain("SUSPECTED ASBESTOS");
    expect(md).toContain("No suspected ACM identified");
  });
});

// RA-7770 — photo AI flagged possible asbestos on a job with nothing drawn.
// The handover document must carry a job-level line, never "No suspected ACM".
describe("buildScopeExport + buildScopeNarrative — job-level photo-AI ACM (RA-7770)", () => {
  const EMPTY_FLOOR = { label: "Ground Floor", fabricJson: { objects: [] } };

  it.each([
    ["no floors", []],
    ["a floor with nothing drawn", [EMPTY_FLOOR]],
  ])("carries a job-level suspected-ACM line with %s", (_name, floors) => {
    const scope = buildScopeExport({
      floors,
      materials: MATERIALS,
      aiRaisedAcm: true,
    });
    expect(scope.compliance.acmElements).toHaveLength(1);
    expect(scope.compliance.acmElements[0]).toMatch(/photo AI/i);
    const md = buildScopeNarrative(scope);
    expect(md).toContain(
      `Suspected asbestos-containing material (ACM) in: ${scope.compliance.acmElements[0]}.`,
    );
    expect(md).toContain("Demolition / strip-out scope is BLOCKED");
    expect(md).not.toContain("No suspected ACM identified");
  });

  it("control: no latch and nothing drawn still reads none identified", () => {
    const scope = buildScopeExport({
      floors: [EMPTY_FLOOR],
      materials: MATERIALS,
    });
    expect(scope.compliance.acmElements).toEqual([]);
    expect(buildScopeNarrative(scope)).toContain(
      "No suspected ACM identified in the annotated elements.",
    );
  });
});
