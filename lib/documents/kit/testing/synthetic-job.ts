/**
 * RestoreAssist document kit — synthetic sample job (RA-9029, AC-9 of the
 * document design spec).
 *
 * Test-only. Every converted renderer is checked against this job. Every
 * person, business, email, phone and address in it is invented and listed in
 * SYNTHETIC_ALLOW_LIST; the fixture guard fails if any value in a field of
 * that kind is not on the list, so a real customer detail cannot slip in.
 */

export const SYNTHETIC_ALLOW_LIST = {
  names: ["Sample Restoration Co", "Alex Example", "Jordan Sample", "Riley Placeholder"],
  emails: ["office@sample.example", "alex@example.com", "jordan@example.com"],
  phones: ["0400 000 000", "02 9000 0000"],
  addresses: ["1 Sample Street, Exampleton NSW 2000", "2 Fixture Lane, Testville VIC 3000"],
} as const;

export interface SyntheticReading {
  room: string;
  material: string;
  moisturePercent: number;
  takenAt: string;
}

export interface SyntheticJob {
  jobNumber: string;
  businessName: string;
  businessEmail: string;
  businessPhone: string;
  businessAddress: string;
  clientName: string;
  clientEmail: string;
  clientPhone: string;
  propertyAddress: string;
  technicianName: string;
  lossDate: string;
  rooms: string[];
  readings: SyntheticReading[];
  /** Section text in the order a converted report must draw it (AC-7). */
  sections: { heading: string; body: string }[];
  totals: { exGst: string; gst: string; incGst: string };
  /** Evidence photos by plate id. Every id must be on SYNTHETIC_PHOTO_MANIFEST. */
  photos: { id: string; title: string; capturedAt: string }[];
}

export const SYNTHETIC_JOB: SyntheticJob = {
  jobNumber: "RA-0001",
  businessName: "Sample Restoration Co",
  businessEmail: "office@sample.example",
  businessPhone: "02 9000 0000",
  businessAddress: "2 Fixture Lane, Testville VIC 3000",
  clientName: "Alex Example",
  clientEmail: "alex@example.com",
  clientPhone: "0400 000 000",
  propertyAddress: "1 Sample Street, Exampleton NSW 2000",
  technicianName: "Jordan Sample",
  lossDate: "2026-01-15",
  rooms: ["Kitchen", "Hallway", "Bedroom 2"],
  readings: [
    { room: "Kitchen", material: "Plasterboard", moisturePercent: 18.5, takenAt: "2026-01-15T09:00:00+10:00" },
    { room: "Hallway", material: "Timber floor", moisturePercent: 22.1, takenAt: "2026-01-15T09:20:00+10:00" },
    { room: "Bedroom 2", material: "Carpet", moisturePercent: 31.0, takenAt: "2026-01-15T09:40:00+10:00" },
  ],
  sections: [
    { heading: "Source of loss", body: "A flexible hose under the kitchen sink failed overnight." },
    { heading: "Affected areas", body: "Water reached the kitchen, the hallway and the second bedroom." },
    { heading: "Drying plan", body: "Two dehumidifiers and four air movers were placed on day one." },
  ],
  totals: { exGst: "$1,240.00", gst: "$124.00", incGst: "$1,364.00" },
  photos: [
    { id: "E-01", title: "Kitchen sink cabinet", capturedAt: "Captured 15/01/2026 09:05 on site" },
    { id: "E-02", title: "Hallway skirting", capturedAt: "Captured 15/01/2026 09:22 on site" },
  ],
};

/**
 * The evidence photos a fixture may use (RA-9032). Fixture photos are drawn
 * as plain frames in tests; this list is the only place a photo id may come
 * from, so a real customer photo cannot be wired into a fixture unnoticed.
 */
export const SYNTHETIC_PHOTO_MANIFEST: readonly string[] = ["E-01", "E-02"];

/** Paths of fixture photos whose id is not on the manifest. Never echoes the id. */
export function findUnlistedPhotos(
  job: { photos?: { id: string }[] },
  manifest: readonly string[] = SYNTHETIC_PHOTO_MANIFEST,
): string[] {
  return (job.photos ?? []).flatMap((p, i) => (manifest.includes(p.id) ? [] : [`$.photos[${i}]`]));
}

/**
 * The report's section order for the synthetic job, written down by hand
 * (RA-9032, the AC-7 order phase 1b reuses). A render drawn from the fixture
 * must produce exactly this text, in this order. It is deliberately not derived
 * from the fixture or from any renderer, so a block that reorders or drops
 * words cannot also rewrite what it is checked against.
 */
export const SYNTHETIC_REPORT_ORDER: readonly string[] = [
  "Job",
  "RA-0001",
  "Property",
  "1 Sample Street, Exampleton NSW 2000",
  "Loss date",
  "2026-01-15",
  "Client",
  "Alex Example",
  "Technician",
  "Jordan Sample",
  "Business",
  "Sample Restoration Co",
  "Source of loss",
  "A flexible hose under the kitchen sink failed overnight.",
  "Affected areas",
  "Water reached the kitchen, the hallway and the second bedroom.",
  "Drying plan",
  "Two dehumidifiers and four air movers were placed on day one.",
  "E-01 · Kitchen sink cabinet",
  "Captured 15/01/2026 09:05 on site",
  "E-02 · Hallway skirting",
  "Captured 15/01/2026 09:22 on site",
];

const NAME_KEY = /name$/i;
const EMAIL_KEY = /email$/i;
const PHONE_KEY = /phone$/i;
const ADDRESS_KEY = /address$/i;

export interface FixtureFinding {
  path: string;
  kind: "name" | "email" | "phone" | "address";
}

/**
 * Walk a fixture and report every name, email, phone or address field whose
 * value is not on the synthetic allow-list. Returns the paths only; never
 * echoes the value, in case it is real.
 */
export function findNonSyntheticValues(value: unknown, path = "$"): FixtureFinding[] {
  const findings: FixtureFinding[] = [];
  const kindOf = (key: string): FixtureFinding["kind"] | null =>
    EMAIL_KEY.test(key)
      ? "email"
      : PHONE_KEY.test(key)
        ? "phone"
        : ADDRESS_KEY.test(key)
          ? "address"
          : NAME_KEY.test(key)
            ? "name"
            : null;
  const allowed: Record<FixtureFinding["kind"], readonly string[]> = {
    name: SYNTHETIC_ALLOW_LIST.names,
    email: SYNTHETIC_ALLOW_LIST.emails,
    phone: SYNTHETIC_ALLOW_LIST.phones,
    address: SYNTHETIC_ALLOW_LIST.addresses,
  };
  // The kind is inherited: once a key names a sensitive field, every string
  // beneath it (in arrays or nested objects) is checked as that kind, unless a
  // deeper key names a different sensitive kind.
  const visit = (v: unknown, p: string, kind: FixtureFinding["kind"] | null) => {
    if (Array.isArray(v)) {
      v.forEach((item, i) => visit(item, `${p}[${i}]`, kind));
      return;
    }
    if (v !== null && typeof v === "object") {
      for (const [k, child] of Object.entries(v)) visit(child, `${p}.${k}`, kindOf(k) ?? kind);
      return;
    }
    if (typeof v === "string" && kind !== null && !allowed[kind].includes(v)) {
      findings.push({ path: p, kind });
    }
  };
  visit(value, path, null);
  return findings;
}
