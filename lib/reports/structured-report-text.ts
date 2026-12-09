/**
 * RA-8796: the Basic and Enhanced inspection report, printed as text.
 *
 * Those reports are stored as one JSON object (`type:
 * "restoration_inspection_report"`, built by build-structured-report.ts) and
 * read on screen by components/RestorationInspectionReportViewer.tsx. The
 * package export and the single-report download print text documents through
 * `addTextDocumentToPdf` and `buildReportDocx`, which understand the light
 * markdown this file writes: `#` headings, `- ` bullets and plain lines. So
 * the report is turned into that text here, once, and no second PDF drawer
 * exists.
 *
 * Rules (each has its own test in __tests__/structured-report-text.test.ts):
 *   - Every field is named below. Keys are never walked, so a field the
 *     builder adds later is not printed until someone chooses to print it.
 *   - A price that is not set prints "Rate not set", never $0.00.
 *   - A blocked equipment total prints as blocked, never as a number (RA-8281).
 *   - Empty and null fields are left out.
 *   - No URL is printed (the logo, photos and floor plan images are counted
 *     or captioned only).
 *   - The building-age hazard wording is the screen's, from one shared module.
 *   - Money and dates come from lib/locale/format.ts.
 *
 * Section order follows the screen.
 */
import { formatDate, formatMoney, type Country } from "@/lib/locale/format";
import {
  HAZARD_PANEL_ASBESTOS_ADVICE,
  HAZARD_PANEL_LEAD_ADVICE,
  LEAD_ERA_QUALIFIER,
  hazardEraObservations,
  isPresumedHazard,
  leadNotPresumedSentence,
} from "@/lib/reports/hazard-era-wording";
import {
  RATE_NOT_SET_LABEL,
  sumOrNull,
} from "@/lib/reports/stored-equipment-pricing";
import {
  viewerClosingCompliance,
  viewerCostStandardsPhrase,
  viewerHazardPanelCompliance,
  viewerJurisdiction,
  viewerOpeningStatement,
  type ViewerJurisdiction,
} from "@/lib/reports/viewer-compliance-prose";

export const STRUCTURED_REPORT_TYPE = "restoration_inspection_report";

type Rec = Record<string, unknown>;

/** The screen lists at most this many contents items. */
const CONTENTS_LIMIT = 200;
/** A photograph list longer than this is counted, not captioned in full. */
const PHOTO_CAPTION_LIMIT = 60;

const isRec = (value: unknown): value is Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const recOf = (value: unknown): Rec => (isRec(value) ? value : {});

const listOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];

const recList = (value: unknown): Rec[] => listOf(value).filter(isRec);

/**
 * A printable value, or null. Left out: empty text, the words "null" and
 * "undefined", a non-finite number, and any value that is itself a URL (a
 * photo, logo, floor plan or signed-form address). Words the technician typed
 * print as typed, a link inside them included, as they read on screen
 * (founder ruling 08/12/2026). System addresses are never handed to this
 * function as free text: they are counted or named instead.
 */
function str(value: unknown): string | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : null;
  }
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || /^(null|undefined)$/i.test(text)) return null;
  if (/^(https?:|www\.|data:|blob:)\S*$/i.test(text)) return null;
  return text;
}

const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function strList(value: unknown): string[] {
  return listOf(value)
    .map(str)
    .filter((entry): entry is string => entry !== null);
}

/** "Label: value", with any further lines of a long value kept as plain lines. */
function field(label: string, value: unknown): string[] {
  const text = str(value);
  if (text === null) return [];
  const [first, ...rest] = text.split(/\r?\n/);
  return [`${label}: ${first}`, ...rest.map((line) => line.trim()).filter(Boolean)];
}

const bullet = (text: string | null): string[] => (text ? [`- ${text}`] : []);

/** A heading and its body, or nothing when the body is empty. */
function section(level: number, title: string, body: string[]): string[] {
  const present = body.filter((line) => line.length > 0);
  return present.length === 0
    ? []
    : [`${"#".repeat(level)} ${title}`, ...present];
}

/** A price: its amount, or "Rate not set" when there is no amount. */
function money(value: unknown, country: Country): string {
  const amount = num(value);
  return amount === null
    ? RATE_NOT_SET_LABEL
    : formatMoney(Math.round(amount * 100), country);
}

function dateText(value: unknown, country: Country): string | null {
  const text = str(value);
  if (text === null) return null;
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return text;
  return formatDate(date, country);
}

function join(parts: unknown[], separator = ", "): string | null {
  const present = parts.map(str).filter((p): p is string => p !== null);
  return present.length ? present.join(separator) : null;
}

/** Only the stored restoration inspection report object is printable here. */
export function isRestorationInspectionReport(report: unknown): report is Rec {
  return isRec(report) && report.type === STRUCTURED_REPORT_TYPE;
}

function coverSection(r: Rec, country: Country): string[] {
  const header = recOf(r.header);
  const property = recOf(r.property);
  const incident = recOf(r.incident);
  const businessName = str(header.businessName);
  return section(2, "Professional Restoration Inspection Report", [
    ...field("Business", businessName),
    ...field("Business address", header.businessAddress),
    ...field("ABN", header.businessABN),
    ...field("Phone", header.businessPhone),
    ...field("Email", header.businessEmail),
    ...field("Report number", header.reportNumber),
    ...field("Prepared by", str(incident.technicianName) ?? businessName),
    ...field("Prepared for", str(property.clientName) ?? property.clientCompany),
    ...field("Property ID", property.propertyId),
    ...field("Job No", property.jobNumber),
    ...field(
      "Site address",
      join([property.propertyAddress, property.propertyPostcode, property.state]),
    ),
    ...field(
      "Inspection date",
      dateText(incident.technicianAttendanceDate ?? header.dateGenerated, country),
    ),
    ...field("Instructions", r.reportInstructions),
    ...observationsSection(r),
  ]);
}

/**
 * RA-9004: the screen's observations box. It sits at the foot of the cover,
 * just above the Executive Summary, and so does this.
 */
function observationsSection(r: Rec): string[] {
  const incident = recOf(r.incident);
  const summary = recOf(r.summary);
  const hazards = recOf(r.hazards);
  const psychrometric = recOf(r.psychrometric);

  const observations: string[] = [];
  const rooms = num(summary.roomsAffected);
  if (rooms !== null && rooms > 0) {
    observations.push(`${rooms} room(s) affected by water damage`);
  }
  const category = str(incident.waterCategory);
  if (category) observations.push(`Water category: ${category}`);
  const waterClass = str(incident.waterClass);
  if (waterClass) observations.push(`Water class: ${waterClass}`);
  const averageMoisture = num(summary.averageMoisture);
  if (averageMoisture !== null && averageMoisture !== 0) {
    observations.push(`Average moisture reading: ${averageMoisture.toFixed(1)}%`);
  }
  if (hazards.biologicalMouldDetected === true) {
    const mouldCategory = str(hazards.biologicalMouldCategory);
    observations.push(
      `Biological mould detected${mouldCategory ? ` (${mouldCategory})` : ""}`,
    );
  }
  observations.push(
    ...hazardEraObservations({
      asbestosRisk: str(hazards.asbestosRisk),
      leadRisk: str(hazards.leadRisk),
    }),
  );
  const duration = num(summary.estimatedDuration);
  if (duration !== null && duration !== 0) {
    observations.push(`Estimated restoration duration: ${duration} days`);
  }
  const dryingStatus = str(psychrometric.dryingStatus) ?? str(summary.dryingStatus);
  if (dryingStatus) observations.push(`Drying status: ${dryingStatus}`);

  return section(
    3,
    "The Following Observations are noted:",
    observations.flatMap((line) => bullet(line)),
  );
}

function executiveSummary(
  r: Rec,
  jurisdiction: ViewerJurisdiction,
  country: Country,
): string[] {
  const incident = recOf(r.incident);
  const summary = recOf(r.summary);

  const body: string[] = [viewerOpeningStatement(jurisdiction)];
  const dateOfLoss = dateText(incident.dateOfLoss, country);
  if (dateOfLoss) {
    body.push(`The water damage incident occurred on ${dateOfLoss}.`);
  }
  const source = str(incident.waterSource);
  if (source) {
    body.push(
      `The source of water ingress has been identified as ${source.toLowerCase()}.`,
    );
  }
  // The estimate total: a number only when it is a real number. A null total
  // is a blocked one (an equipment or cost line rate is not set), and says so.
  const equipmentLines = listOf(r.equipment);
  const total = num(summary.totalCost);
  if (total !== null && total > 0) {
    body.push(
      `The preliminary cost estimate for remediation works is ${money(total, country)}, inclusive of equipment, labour, and materials required for ${viewerCostStandardsPhrase(jurisdiction)}.`,
    );
  } else if (
    summary.totalCost === null &&
    (equipmentLines.length > 0 || listOf(r.costEstimates).length > 0)
  ) {
    body.push(`Preliminary cost estimate: ${RATE_NOT_SET_LABEL}.`);
  }

  body.push(viewerClosingCompliance(jurisdiction));
  return section(2, "Executive Summary", body);
}

function inspectionFormSection(r: Rec, country: Country): string[] {
  const incident = recOf(r.incident);
  const property = recOf(r.property);
  const builder = recOf(r.builderDeveloper);
  const owner = recOf(r.ownerManagement);
  const history = recOf(r.maintenanceHistory);

  const inspector = section(3, "Inspector Information", [
    ...field("Inspector name", incident.technicianName),
  ]);
  const structure = section(3, "Structure Information", [
    ...field(
      "Address",
      join([property.propertyAddress, property.propertyPostcode, property.state]),
    ),
    ...field("Job No", property.jobNumber),
    ...field("Builder/Dev company name", builder.companyName),
    ...field("Builder/Dev contact", builder.contact),
    ...field("Builder/Dev address", builder.address),
    ...field("Builder/Dev phone", builder.phone),
    ...field("Owner/Mgmt contact", owner.contactName),
    ...field("Owner/Mgmt phone", owner.phone),
    ...field("Owner/Mgmt email", owner.email),
  ]);
  const maintenance = section(3, "Previous Maintenance and Repair Work", [
    ...field("Date of last inspection", dateText(history.lastInspectionDate, country)),
    ...field(
      "Has any scope of work to the building changed since last inspection?",
      history.buildingChangedSinceLastInspection,
    ),
    ...field(
      "Has any changes, additions or new penetrations been made to roof since last inspection?",
      history.structureChangesSinceLastInspection,
    ),
    ...field("Was there previous leakage?", history.previousLeakage),
    ...field("Emergency repair performed?", history.emergencyRepairPerformed),
  ]);
  return section(2, "Residential Restoration Inspection Form", [
    ...inspector,
    ...structure,
    ...maintenance,
  ]);
}

function tierSections(r: Rec): string[] {
  const depth = str(r.reportDepthLevel);
  const enhanced = depth === "Enhanced" || depth === "Optimised";
  const out: string[] = [];

  if (enhanced) {
    const t1 = recOf(r.tier1);
    const pets = str(t1.T1_Q4_petsPresent);
    const occupancy = str(t1.T1_Q4_occupancyStatus);
    out.push(
      ...section(3, "Tier 1: Critical Assessment", [
        ...field("Property Type", t1.T1_Q1_propertyType),
        ...field("Construction Year", t1.T1_Q2_constructionYear),
        ...field("Water Source", t1.T1_Q3_waterSource),
        ...field(
          "Occupancy Status",
          occupancy ? `${occupancy}${pets ? ` (Pets: ${pets})` : ""}` : null,
        ),
        ...field("Rooms Affected", t1.T1_Q5_roomsAffected),
        ...field("Materials Affected", strList(t1.T1_Q6_materialsAffected).join(", ")),
        ...field("Hazards Identified", strList(t1.T1_Q7_hazards).join(", ")),
        ...field("Water Duration", t1.T1_Q8_waterDuration),
      ]),
    );
    const t2 = recOf(r.tier2);
    out.push(
      ...section(3, "Tier 2: Enhanced Assessment", [
        ...field("Detailed Moisture Readings", t2.T2_Q1_moistureReadings),
        ...field("Water Migration Pattern", t2.T2_Q2_waterMigrationPattern),
        ...field("Equipment Deployed", t2.T2_Q3_equipmentDeployed),
        ...field("Affected Contents", t2.T2_Q4_affectedContents),
        ...field("Structural Concerns", strList(t2.T2_Q5_structuralConcerns).join(", ")),
        ...field(
          "Building Services Affected",
          strList(t2.T2_Q6_buildingServicesAffected).join(", "),
        ),
        ...field("Insurance Considerations", t2.T2_Q7_insuranceConsiderations),
      ]),
    );
  }
  if (depth === "Optimised") {
    const t3 = recOf(r.tier3);
    out.push(
      ...section(3, "Tier 3: Optimised Assessment", [
        ...field("Timeline Requirements", t3.T3_Q1_timelineRequirements),
        ...field("Drying Preferences", t3.T3_Q2_dryingPreferences),
        ...field("Chemical Treatment Requirements", t3.T3_Q3_chemicalTreatment),
        ...field("Total Affected Area", t3.T3_Q4_totalAffectedArea),
        ...field("Class 4 Drying Assessment", t3.T3_Q5_class4DryingAssessment),
      ]),
    );
  }
  return out;
}

function propertyAndIncident(r: Rec, country: Country): string[] {
  const property = recOf(r.property);
  const incident = recOf(r.incident);
  const propertyInfo = section(3, "Property Information", [
    ...field("Property ID", property.propertyId),
    ...field("Job Number", property.jobNumber),
    ...field("Building Age", property.buildingAge),
    ...field("Structure Type", property.structureType),
    ...field("Access Notes", property.accessNotes),
  ]);
  const incidentDetails = section(3, "Incident Details", [
    ...field("Date of Loss", dateText(incident.dateOfLoss, country)),
    ...field(
      "Technician Attendance",
      dateText(incident.technicianAttendanceDate, country),
    ),
    ...field("Technician", incident.technicianName),
    ...field("Claim Reference", incident.claimReferenceNumber),
    ...field("Insurer", incident.insurerName),
    ...field("Water Source", incident.waterSource),
    ...field("Water Category", incident.waterCategory),
    ...field("Water Class", incident.waterClass),
  ]);
  return section(2, "Property & Incident Information", [
    ...propertyInfo,
    ...incidentDetails,
    ...tierSections(r),
  ]);
}

function environmentSection(r: Rec): string[] {
  const env = recOf(r.environmental);
  const classification = recOf(r.classification);
  const psychro = recOf(r.psychrometric);

  const temperature = num(env.ambientTemperature);
  const humidity = num(env.humidityLevel);
  const dewPoint = num(env.dewPoint);
  const environmental = section(3, "Environmental Data", [
    ...field("Temperature", temperature === null ? null : `${temperature}°C`),
    ...field("Humidity", humidity === null ? null : `${humidity}%`),
    ...field("Dew Point", dewPoint === null ? null : `${dewPoint}°C`),
  ]);
  const classed = section(3, "IICRC Classification", [
    ...field("Category", classification.category),
    ...field("Class", classification.class),
    ...field("Justification", classification.justification),
    ...field("Standard Reference", classification.standardReference),
  ]);
  const psychrometric = section(3, "Psychrometric Assessment", [
    ...field("Drying Index", psychro.dryingIndex),
    ...field("Drying Status", psychro.dryingStatus),
    ...field("Recommendation", psychro.recommendation),
  ]);
  return section(2, "Environmental Conditions & Classification", [
    ...environmental,
    ...classed,
    ...psychrometric,
  ]);
}

function affectedAreasSection(r: Rec): string[] {
  const body: string[] = [];
  recList(r.affectedAreas).forEach((area, index) => {
    const name = str(area.name);
    const readings = recList(area.moistureReadings).flatMap((reading) => {
      const value = num(reading.value);
      if (value === null) return [];
      const location = str(reading.location);
      const unit = str(reading.unit);
      return bullet(`${location ? `${location}: ` : ""}${value}${unit ? ` ${unit}` : ""}`);
    });
    body.push(
      ...section(3, `Area ${index + 1}${name ? `: ${name}` : ""}`, [
        ...field("Description", area.description),
        ...field("Materials Affected", strList(area.materials).join(", ")),
        ...(readings.length > 0 ? ["Moisture Readings:", ...readings] : []),
      ]),
    );
  });
  return section(2, "Affected Areas", body);
}

function moistureReadingsSection(r: Rec): string[] {
  const body = recList(r.moistureReadings).flatMap((reading) => {
    const level = num(reading.moistureLevel);
    if (level === null) return [];
    const unit = str(reading.unit);
    const parts = [
      str(reading.location),
      str(reading.surfaceType) ? `Surface type: ${str(reading.surfaceType)}` : null,
      `Moisture level: ${level}${unit ? ` ${unit}` : ""}`,
      str(reading.depth) ? `Depth: ${str(reading.depth)}` : null,
    ];
    return bullet(join(parts, "; "));
  });
  return section(2, "Detailed Moisture Readings", body);
}

function hazardsSection(r: Rec, jurisdiction: ViewerJurisdiction): string[] {
  const hazards = recOf(r.hazards);
  const body: string[] = [];

  if (hazards.biologicalMouldDetected === true) {
    body.push("**Biological Mould Detected**");
    body.push(...field("Category", hazards.biologicalMouldCategory));
    body.push("Appropriate containment and remediation protocols required.");
  }
  const asbestos = str(hazards.asbestosRisk);
  if (asbestos) {
    body.push("**Potential Asbestos Risk**");
    body.push(
      `Compliance: ${viewerHazardPanelCompliance("asbestos", asbestos, jurisdiction)} ${HAZARD_PANEL_ASBESTOS_ADVICE}`,
    );
  }
  const lead = str(hazards.leadRisk);
  if (lead && isPresumedHazard(lead)) {
    body.push("**Potential Lead Risk**");
    body.push(
      `Compliance: ${viewerHazardPanelCompliance("lead", lead, jurisdiction)}${
        jurisdiction === "AU" ? ` This is ${LEAD_ERA_QUALIFIER}.` : ""
      } ${HAZARD_PANEL_LEAD_ADVICE}`,
    );
  } else if (lead) {
    body.push("**Lead Not Presumed From Building Age**");
    body.push(leadNotPresumedSentence(lead));
  }
  const screen = str(hazards.methamphetamineScreen);
  if (screen) {
    body.push(`**Methamphetamine Screen: ${screen}**`);
    body.push(...field("Tests Performed", hazards.methamphetamineTestCount));
  }
  return section(2, "Hazards Assessment", body);
}

function equipmentSection(r: Rec, country: Country): string[] {
  const lines = recList(r.equipment);
  if (lines.length === 0) return [];
  const rows = lines.flatMap((line) => {
    const duration = num(line.estimatedDuration);
    return bullet(
      join(
        [
          str(line.name) ?? "Equipment",
          `Quantity: ${num(line.quantity) ?? 0}`,
          `Daily rate: ${money(line.dailyRate, country)}`,
          duration === null ? null : `Duration: ${duration} days`,
          `Total cost: ${money(line.totalCost, country)}`,
        ],
        "; ",
      ),
    );
  });
  // RA-8281: the total is summed from the lines in whole cents. Any line
  // without an amount blocks it, and so does a null total on the report
  // itself. The cached equipmentTotal is never printed as money.
  const sum = sumOrNull(lines.map((line) => line.totalCost));
  const blocked = sum === null || r.equipmentTotal === null;
  return section(2, "Equipment Deployment", [
    ...rows,
    `**Total Equipment Cost: ${blocked ? RATE_NOT_SET_LABEL : money(sum, country)}**`,
  ]);
}

function complianceSection(r: Rec): string[] {
  const compliance = recOf(r.compliance);
  // Standards are printed as the builder stored them; none is added here.
  const standards = strList(compliance.standards).flatMap((s) => bullet(s));
  return section(2, "Compliance & Standards", [
    ...standards,
    ...field("State", compliance.state),
    ...field("Building Authority", compliance.buildingAuthority),
    ...field("Work Safety Authority", compliance.workSafetyAuthority),
    ...field("EPA Authority", compliance.epaAuthority),
  ]);
}

function contentsSection(r: Rec, country: Country): string[] {
  const manifest = recOf(r.contentsManifest);
  const items = recList(manifest.items);
  if (items.length === 0) return [];
  const total = num(manifest.totalEstimatedValueAud);
  const rows = items.slice(0, CONTENTS_LIMIT).flatMap((item) => {
    const value = num(item.estimatedValueAud);
    return bullet(
      join(
        [
          item.description,
          item.room,
          str(item.category)?.replace(/_/g, " "),
          value === null ? null : money(value, country),
        ],
        "; ",
      ),
    );
  });
  const more = items.length - CONTENTS_LIMIT;
  return section(2, "Contents Manifest", [
    `${items.length} item${items.length === 1 ? "" : "s"} recorded${
      total === null ? "" : `; estimated total value ${money(total, country)}`
    }.`,
    ...rows,
    ...(more > 0 ? [`${more} further item(s) are recorded but not listed here.`] : []),
  ]);
}

function recommendationsSection(r: Rec): string[] {
  const body = listOf(r.recommendations).flatMap((entry) => {
    if (typeof entry === "string") return bullet(str(entry));
    if (!isRec(entry)) return [];
    const text = str(entry.text);
    if (!text) return [];
    const label = join(
      [str(entry.severity), str(entry.category)?.replace(/_/g, " ")],
      " · ",
    );
    const clause = str(entry.clause);
    return bullet(`${label ? `${label}: ` : ""}${text}${clause ? ` (${clause})` : ""}`);
  });
  return section(2, "Recommendations & Considerations", body);
}

function ppeSection(r: Rec): string[] {
  if (!isRec(r.ppe)) return [];
  const ppe = r.ppe;
  const respiratory = str(ppe.respiratory);
  const body: string[] = [];
  if (respiratory) {
    body.push(
      `Respiratory: ${
        respiratory === "none"
          ? "None required for this hazard class"
          : `${respiratory} (AS/NZS 1715/1716)`
      }${ppe.decontamination === true ? " · decontamination on exit" : ""}`,
    );
  }
  body.push(...strList(ppe.items).flatMap((item) => bullet(item)));
  body.push(...strList(ppe.escalations).flatMap((item) => bullet(item)));
  const references = strList(ppe.references);
  if (references.length > 0) body.push(references.join(" · "));
  return section(2, "Required PPE", body);
}

function equipmentPlanSection(r: Rec): string[] {
  if (!isRec(r.equipmentPlan)) return [];
  const plan = r.equipmentPlan;
  const budget = recOf(plan.budget);
  const body: string[] = [];
  const circuits = num(budget.circuits);
  const rating = num(budget.circuitRatingA);
  const usable = num(budget.siteUsableA);
  const derate = num(budget.deratePct);
  const perCircuit = num(budget.perCircuitUsableA);
  if (usable !== null && derate !== null) {
    const supply =
      plan.powerAssumed === true
        ? "Assumed 2× 20A/230V (confirm on site)"
        : circuits !== null && rating !== null
          ? `${circuits}× ${rating}A/230V`
          : null;
    body.push(
      `Power: ${supply ? `${supply} — ` : ""}${usable}A usable @ ${Math.round(derate * 100)}% derate (AS/NZS 3000)${
        perCircuit === null ? "" : `, ${perCircuit}A/circuit`
      }.`,
    );
  }
  for (const phase of recList(plan.phases)) {
    const lines = recList(phase.lines)
      .map((line) => `${num(line.quantity) ?? 0}× ${(str(line.kind) ?? "").replace("_", " ")}`)
      .join(", ");
    const total = num(phase.totalA);
    body.push(
      ...bullet(
        `${str(phase.label) ?? "Phase"}: ${lines}${total === null ? "" : ` — ${total}A`}${
          phase.fits === false ? " (exceeds supply)" : ""
        }${phase.airMoversAllowed === false ? " · no air movers (mould active)" : ""}`,
      ),
    );
  }
  body.push(...strList(plan.advisories).flatMap((a) => bullet(a)));
  return section(2, "Equipment & Safety Plan", body);
}

function floorPlansSection(r: Rec): string[] {
  // As on the screen, only a floor with an image is shown. Captions only.
  const floors = recList(r.floorPlans).filter((f) => f.imageUrl);
  if (floors.length === 0) return [];
  const captions = floors.flatMap((floor) => {
    const number = num(floor.floorNumber);
    return bullet(
      str(floor.floorLabel) ?? (number === null ? "Floor plan" : `Floor ${number}`),
    );
  });
  return section(2, "Floor Plans", [
    `${floors.length} floor plan${floors.length === 1 ? "" : "s"} recorded for this job:`,
    ...captions,
  ]);
}

function authorisationsSection(r: Rec, country: Country): string[] {
  const body = recList(r.signedAuthorityForms).flatMap((form) => {
    const name = str(form.name);
    if (!name) return [];
    const signed = dateText(form.completedAt, country);
    return bullet(`${name}${signed ? ` (signed ${signed})` : ""}`);
  });
  return section(2, "Signed Client Authorisations", body);
}

function scopeSection(r: Rec): string[] {
  const body = recList(r.scopeItems).flatMap((item) => {
    const description = str(item.description);
    if (!description) return [];
    const quantity = num(item.quantity);
    const unit = str(item.unit);
    const justification = str(item.justification);
    return bullet(
      `${description}${quantity === null ? "" : `: ${quantity}${unit ? ` ${unit}` : ""}`}${
        justification ? `. ${justification}` : ""
      }`,
    );
  });
  return section(2, "Scope of Works", body);
}

function costSection(r: Rec, country: Country): string[] {
  const body = recList(r.costEstimates).flatMap((item) => {
    const description = str(item.description);
    if (!description) return [];
    const quantity = num(item.quantity);
    const unit = str(item.unit);
    const note = str(item.rateNote);
    return bullet(
      join(
        [
          description,
          quantity === null ? null : `Quantity: ${quantity}${unit ? ` ${unit}` : ""}`,
          `Rate: ${money(item.rate, country)}`,
          `Total: ${money(item.total, country)}`,
          note && note !== `${RATE_NOT_SET_LABEL}.` ? note : null,
        ],
        "; ",
      ),
    );
  });
  return section(2, "Preliminary Cost Estimate", body);
}

function photosSection(r: Rec): string[] {
  const photos = recList(r.photos);
  if (photos.length === 0) return [];
  // The count, and the captions that are not themselves a link. Never a URL.
  const captions = photos
    .map((photo) => str(photo.caption) ?? str(photo.location))
    .filter((c): c is string => c !== null);
  const shown = captions.slice(0, PHOTO_CAPTION_LIMIT);
  return section(2, "Photographic Evidence", [
    `${photos.length} photograph${photos.length === 1 ? "" : "s"} recorded for this job.`,
    ...shown.flatMap((caption) => bullet(caption)),
    ...(captions.length > shown.length
      ? [`${captions.length - shown.length} further caption(s) are not listed here.`]
      : []),
  ]);
}

function notesSection(r: Rec): string[] {
  const notes = str(r.technicianNotes);
  return section(
    2,
    "Technician Field Notes",
    notes ? notes.split(/\r?\n/).map((l) => l.trim()) : [],
  );
}

/**
 * The report as text for the shared renderer, or null when `report` is not a
 * restoration inspection report object (a string, a list, the legacy visual
 * format with `header` and `summaryMetrics`, anything else).
 */
export function structuredReportToText(report: unknown): string | null {
  if (!isRestorationInspectionReport(report)) return null;
  const r = report;

  const compliance = recOf(r.compliance);
  const property = recOf(r.property);
  const jurisdiction = viewerJurisdiction({
    state: str(compliance.state) ?? str(property.state),
    workSafetyAuthority: str(compliance.workSafetyAuthority),
    standards: strList(compliance.standards),
  });
  const country: Country = jurisdiction === "NZ" ? "NZ" : "AU";

  const blocks = [
    coverSection(r, country),
    executiveSummary(r, jurisdiction, country),
    inspectionFormSection(r, country),
    propertyAndIncident(r, country),
    environmentSection(r),
    affectedAreasSection(r),
    moistureReadingsSection(r),
    hazardsSection(r, jurisdiction),
    equipmentSection(r, country),
    complianceSection(r),
    contentsSection(r, country),
    recommendationsSection(r),
    ppeSection(r),
    equipmentPlanSection(r),
    floorPlansSection(r),
    authorisationsSection(r, country),
    scopeSection(r),
    costSection(r, country),
    photosSection(r),
    notesSection(r),
  ];
  return blocks
    .filter((block) => block.length > 0)
    .map((block) => block.join("\n"))
    .join("\n");
}

/**
 * The stored `detailedReport` string as printable text: null when it is not
 * JSON, not an object, or not a restoration inspection report. Never throws, so
 * an unreadable value is left out and named, not a failed export.
 */
export function storedReportToPrintableText(
  content: string | null | undefined,
): string | null {
  try {
    return structuredReportToText(JSON.parse((content ?? "").trim()));
  } catch (error) {
    console.error("[structured-report-text] stored report not printable:", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
