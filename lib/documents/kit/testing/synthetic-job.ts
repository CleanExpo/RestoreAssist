/**
 * RestoreAssist document kit — synthetic sample job (RA-9029, spec AC-9).
 *
 * Test-only. Every converted renderer is checked against this job. Every
 * person, business, email, phone and address in it is invented and listed in
 * SYNTHETIC_ALLOW_LIST; the fixture guard fails if any value in a field of
 * that kind is not on the list, so a real customer detail cannot slip in.
 */

export const SYNTHETIC_ALLOW_LIST = {
  names: ["Sample Restoration Co", "Alex Example", "Jordan Sample", "Riley Placeholder"],
  emails: ["office@sample-restoration.example", "alex@example.com", "jordan@example.com"],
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
}

export const SYNTHETIC_JOB: SyntheticJob = {
  jobNumber: "RA-0001",
  businessName: "Sample Restoration Co",
  businessEmail: "office@sample-restoration.example",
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
};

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
  const visit = (v: unknown, p: string, key: string | null) => {
    if (Array.isArray(v)) {
      v.forEach((item, i) => visit(item, `${p}[${i}]`, key));
      return;
    }
    if (v !== null && typeof v === "object") {
      for (const [k, child] of Object.entries(v)) visit(child, `${p}.${k}`, k);
      return;
    }
    if (typeof v !== "string" || key === null) return;
    const check = (kind: FixtureFinding["kind"], allowed: readonly string[]) => {
      if (!allowed.includes(v)) findings.push({ path: p, kind });
    };
    if (EMAIL_KEY.test(key)) check("email", SYNTHETIC_ALLOW_LIST.emails);
    else if (PHONE_KEY.test(key)) check("phone", SYNTHETIC_ALLOW_LIST.phones);
    else if (ADDRESS_KEY.test(key)) check("address", SYNTHETIC_ALLOW_LIST.addresses);
    else if (NAME_KEY.test(key)) check("name", SYNTHETIC_ALLOW_LIST.names);
  };
  visit(value, path, null);
  return findings;
}
