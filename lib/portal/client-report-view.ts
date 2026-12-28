/**
 * RA-8847 (founder approval 3 Dec 2026): the one owner of what a client is
 * shown of a report: findings, affected rooms, photos, the work to be done and
 * the price. Never technician notes, report instructions, access notes or a
 * raw data block.
 *
 * It is an ALLOW-LIST at every level. A value reaches a client only because a
 * line below picks it by name, as plain text, a number, a flag or a date; a
 * column or JSON key added later is dropped. Never spread a stored record or a
 * parsed object into the view.
 *
 * Written narrative (`detailedReport` prose) and the scope of works document
 * are not on the list. The structured report is read key by key. The list
 * chooses fields; it does not inspect the text typed into them.
 *
 * The one price keeps the name `lib/auth/redact-money.ts` already knows
 * (`totalCost`), so that file stays the only rule about who may see it.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  moistureRowGoal,
  type DryingGoalTableRow,
  pickReferenceReadings,
} from "@/lib/iicrc-dry-standards";
import { lineTotal } from "@/lib/estimate-lines";
import { isMoistureContentUnit, readingText } from "@/lib/moisture/units";
import type { IICRCReportData } from "@/lib/generate-iicrc-report-pdf";
import {
  prepareReportPhotos,
  type InspectionPhotoRow,
} from "@/lib/reports/inspection-photos-to-images";
import type { MouldLabAssessment } from "@/lib/reports/mould-lab-results";
import {
  relationalDryingGoalRows,
  relationalMoistureToPdfRows,
  type RelationalMoistureReading,
} from "@/lib/reports/pdf-moisture-readings";
import type { ReportRoomObservation } from "@/lib/reports/room-observations";
import {
  readEquipmentDeploymentLog,
  type EquipmentDeploymentRow,
} from "@/lib/reports/stored-equipment-pricing";
import type { StormReportAssessment } from "@/lib/reports/storm-assessment-rows";
import {
  WORKSPACE_OWNER_SELECT,
  workspaceBusiness,
} from "@/lib/reports/workspace-business";

const MAX_ROWS = 500;
const MAX_WORK_ITEMS = 200;
/** Photos fetched on each page load, and the bytes of them drawn. */
const MAX_PAGE_PHOTOS = 6;
const MAX_PAGE_PHOTO_BYTES = 4 * 1024 * 1024;

export const CLIENT_REPORT_SELECT = {
  id: true,
  reportNumber: true,
  title: true,
  status: true,
  hazardType: true,
  clientName: true,
  propertyAddress: true,
  propertyPostcode: true,
  structureType: true,
  buildingAge: true,
  inspectionDate: true,
  incidentDate: true,
  completionDate: true,
  createdAt: true,
  technicianName: true,
  waterCategory: true,
  waterClass: true,
  sourceOfWater: true,
  affectedArea: true,
  totalCost: true,
  detailedReport: true,
  scopeAreas: true,
  scopeOfWorksData: true,
  moistureReadings: true,
  psychrometricReadings: true,
  psychrometricAssessment: true,
  equipmentSelection: true,
  user: {
    select: {
      name: true,
      email: true,
      businessName: true,
      businessAddress: true,
      businessABN: true,
      businessPhone: true,
      businessEmail: true,
      role: WORKSPACE_OWNER_SELECT.role,
      organization: WORKSPACE_OWNER_SELECT.organization,
    },
  },
  client: { select: { name: true } },
  inspection: {
    select: {
      id: true,
      userId: true,
      workspaceId: true,
      user: { select: { organizationId: true } },
      claimType: true,
      mouldRemediationAssessment: {
        select: {
          mouldConditionLevel: true,
          airSamplingRequired: true,
          samplingDate: true,
          labName: true,
          labReportReference: true,
          sporeType: true,
          sporeCountPreRemediation: true,
          sporeCountPostRemediation: true,
          outdoorBaselineCount: true,
          clearanceCriterion: true,
          iepAssessmentRequired: true,
        },
      },
      stormDamageAssessment: {
        select: {
          bomEventReference: true,
          windSpeedKmh: true,
          eventType: true,
          eventTimestamp: true,
          roofMaterialType: true,
          roofDamageAreaM2: true,
          damagePenetration: true,
          waterIngressPoints: true,
          engineerClearanceRequired: true,
          emergencyTarpingCompleted: true,
          emergencyTarpingM2: true,
          emergencyTarpingTimestamp: true,
          waterCategory: true,
          asbestosRiskFlag: true,
        },
      },
      roomObservations: {
        orderBy: { observedAt: "asc" },
        take: MAX_ROWS,
        select: {
          roomLabel: true,
          kind: true,
          basis: true,
          odourIntensity: true,
          odourPattern: true,
          areaM2: true,
          surface: true,
          observedAt: true,
        },
      },
      dryingGoalRecord: { select: { materialTargets: true } },
      moistureReadings: {
        where: { invalidatedAt: null },
        // Not limited here: a goal or a scale can come from any reading, so all
        // are judged before the list is cut to MAX_ROWS.
        orderBy: { recordedAt: "asc" },
        select: {
          id: true,
          location: true,
          surfaceType: true,
          depth: true,
          sketchRoomId: true,
          mapX: true,
          mapY: true,
          moistureLevel: true,
          unit: true,
          isBaseline: true,
          recordedAt: true,
          createdAt: true,
        },
      },
      scopeItems: {
        where: { isSelected: true },
        orderBy: { createdAt: "asc" },
        take: MAX_WORK_ITEMS,
        select: { description: true, quantity: true, unit: true },
      },
      photos: {
        orderBy: { timestamp: "asc" },
        take: MAX_ROWS,
        select: {
          id: true,
          inspectionId: true,
          url: true,
          thumbnailUrl: true,
          mimeType: true,
        },
      },
      _count: { select: { photos: true, roomObservations: true } },
    },
  },
} satisfies Prisma.ReportSelect;

export interface ClientRoom {
  name: string | null;
  material: string | null;
  category: string | null;
  class: string | null;
  area: string | null;
  wetPercentage: number | null;
}

export interface ClientMoistureReading {
  location: string | null;
  material: string | null;
  surfaceType: string | null;
  moistureLevel: number | null;
  unit: string | null;
  isBaseline: boolean;
  date: string | null;
  readingText: string;
  goalText: string;
  status: string;
}

export interface ClientPsychrometricReading {
  location: string | null;
  temperature: number | null;
  relativeHumidity: number | null;
  gramsPerPound: number | null;
  dewPoint: number | null;
  date: string | null;
}

export interface ClientWorkItem {
  description: string;
  quantity: number | null;
  unit: string | null;
}

export interface ClientReportView {
  id: string;
  reportNumber: string | null;
  title: string;
  status: string;
  hazardType: string;
  claimType: string | null;
  clientName: string;
  propertyAddress: string;
  propertyPostcode: string | null;
  structureType: string | null;
  buildingAge: number | null;
  inspectionDate: Date | null;
  incidentDate: Date | null;
  completionDate: Date | null;
  createdAt: Date | null;
  technicianName: string | null;
  /** The author, as the web pages' headers name them. */
  user: {
    name: string | null;
    email: string | null;
    businessName: string | null;
    businessAddress: string | null;
    businessABN: string | null;
    businessPhone: string | null;
    businessEmail: string | null;
  };
  /** RA-7727: the workspace owner's business, which the PDF header names. */
  workspace: ReturnType<typeof workspaceBusiness>;
  /** Name only: contact details do not travel on a link. */
  client: { name: string } | null;
  waterCategory: string | null;
  waterClass: string | null;
  sourceOfWater: string | null;
  affectedArea: number | null;
  rooms: ClientRoom[];
  moistureReadings: ClientMoistureReading[];
  /**
   * The goals the job's readings are held to, worked out from all of them
   * before the list above is cut. Null for a report with only its own older rows.
   */
  dryingGoalRows: DryingGoalTableRow[] | null;
  psychrometricReadings: ClientPsychrometricReading[];
  equipment: EquipmentDeploymentRow[];
  mouldAssessment: MouldLabAssessment | null;
  stormAssessment: StormReportAssessment | null;
  roomObservations: ReportRoomObservation[];
  roomObservationsOmitted: number;
  /** The work to be done. */
  scopeItems: ClientWorkItem[];
  /**
   * The one price, in whole cents above zero. No stored total records whether
   * it includes GST, so no surface says.
   */
  totalCost: number | null;
  photos: InspectionPhotoRow[];
  photoCount: number;
  photoBinding: { inspectionId: string } | null;
}

type Rec = Record<string, unknown>;

const rec = (v: unknown): Rec =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {};
const list = (v: unknown): Rec[] => (Array.isArray(v) ? v.map(rec) : []);

/** Plain text or a number as text. An object under an allowed key is dropped. */
function str(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === "string" && v.trim() !== "") return v;
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return null;
}

/** A number, or text that reads as one. Nothing else is converted. */
function num(...values: unknown[]): number | null {
  for (const v of values) {
    if (typeof v !== "number" && (typeof v !== "string" || v.trim() === "")) {
      continue;
    }
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

const flag = (v: unknown): boolean | null =>
  typeof v === "boolean" ? v : null;

function date(...values: unknown[]): Date | null {
  for (const v of values) {
    if (!(v instanceof Date) && typeof v !== "string") continue;
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return null;
}

const dateText = (...values: unknown[]): string | null =>
  date(...values)?.toISOString() ?? null;

const positive = (v: unknown): number | null => {
  const n = num(v);
  return n !== null && n > 0 ? n : null;
};

/** Stored JSON text, or null. A column that does not parse shows nothing. */
function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value ?? null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

/** The structured basic or enhanced report. Anything else in the column is `{}`. */
function structuredReport(detailedReport: unknown): Rec {
  const parsed = rec(parseJson(detailedReport));
  return parsed.type === "restoration_inspection_report" ? parsed : {};
}

function workItem(row: Rec): ClientWorkItem | null {
  const description = str(row.description);
  if (!description) return null;
  return {
    description,
    quantity: num(row.quantity, row.qty),
    unit: str(row.unit),
  };
}

const workItems = (rows: Rec[]): ClientWorkItem[] =>
  rows.map(workItem).filter((item): item is ClientWorkItem => item !== null);

/**
 * The one price a link shows: the report's total, or null, which every surface
 * prints as "To be confirmed". No itemised price line travels on a link. The
 * report's recorded total wins, zero included, so an older figure never comes
 * back; a zero cannot be told from "not priced". The figure is rounded to
 * cents here, half up, so no surface rounds it its own way.
 */
function clientTotal(recorded: unknown, structured: Rec): number | null {
  const stored = num(recorded) ?? num(rec(structured.summary).totalCost);
  return stored === null ? null : positive(lineTotal(1, stored));
}

function rooms(scopeAreas: unknown, structured: Rec): ClientRoom[] {
  const stored = list(parseJson(scopeAreas));
  const rows = stored.length > 0 ? stored : list(structured.affectedAreas);
  return rows.map((a) => ({
    name: str(a.roomName, a.roomZoneId, a.name),
    material: str(a.material, a.primaryMaterial),
    category: str(a.category),
    class: str(a.class, a.damageClass),
    area: str(a.area, a.affectedSquareFootage),
    wetPercentage: num(a.wetPercentage),
  }));
}

function moisture(
  relational: unknown,
  materialTargets: unknown,
  column: unknown,
  structured: Rec,
): ClientMoistureReading[] {
  const live = Array.isArray(relational) ? relational : [];
  let rows: Rec[] =
    live.length > 0
      ? relationalMoistureToPdfRows(live as RelationalMoistureReading[], materialTargets).slice(
          -MAX_ROWS,
        )
      : [];
  const judged = rows.length > 0;
  if (!judged) {
    const parsed = parseJson(column);
    rows = list(Array.isArray(parsed) ? parsed : Object.values(rec(parsed)));
  }
  if (rows.length === 0) rows = list(structured.moistureReadings);

  const picked = rows
    .map((r) => ({
      location: str(r.location, r.room, r.roomZoneId),
      material: str(r.material, r.materialType, r.surfaceType),
      surfaceType: str(r.surfaceType),
      moistureLevel: num(r.moistureLevel, r.value, r.reading, r.moisture),
      unit: str(r.unit),
      isBaseline: r.isBaseline === true,
      date: dateText(r.date, r.readingDate),
      // Set on rows from the job's own readings, which arrive already judged.
      // The report's own older JSON can't claim a verdict.
      readingText: judged ? str(r.readingText) : null,
      goalText: judged ? str(r.goalText) : null,
      status: judged ? str(r.status) : null,
    }))
    .filter((r) => r.moistureLevel !== null);

  // RA-8508: the same goal and status the PDF prints, from their owner.
  const references = pickReferenceReadings(
    picked.map((r) => ({
      surfaceType: r.surfaceType ?? r.material,
      moistureLevel: r.moistureLevel as number,
      isBaseline: r.isBaseline,
      unit: r.unit,
      invalidatedAt: null,
      recordedAt: r.date,
    })),
  );
  return picked.map((r) => {
    if (r.readingText && r.goalText && r.status) {
      return { ...r, readingText: r.readingText, goalText: r.goalText, status: r.status };
    }
    // Only what the shared owner (lib/moisture/units.ts) counts as moisture
    // content is a percentage of it and has a drying goal. Anything else is
    // printed in its own unit and not judged, so a humidity figure never gets a
    // moisture verdict on a client copy.
    const content = isMoistureContentUnit(r.unit);
    const goal = content
      ? moistureRowGoal(
          {
            material: r.material,
            surfaceType: r.surfaceType,
            moistureLevel: r.moistureLevel as number,
            isBaseline: r.isBaseline,
            unit: r.unit,
          },
          references,
        )
      : { goalText: "—", status: "—" };
    return {
      ...r,
      readingText: readingText(r.moistureLevel as number, r.unit),
      goalText: goal.goalText,
      status: goal.status,
    };
  });
}

function psychrometric(
  column: unknown,
  assessment: unknown,
): ClientPsychrometricReading[] {
  const direct = parseJson(column);
  const rows = Array.isArray(direct)
    ? list(direct)
    : list(rec(parseJson(assessment)).readings);
  return rows.map((r) => ({
    location: str(r.location, r.room),
    temperature: num(r.temperature, r.temp),
    relativeHumidity: num(r.relativeHumidity, r.rh, r.humidity),
    gramsPerPound: num(r.gramsPerPound, r.gpp),
    dewPoint: num(r.dewPoint, r.dew),
    date: dateText(r.date),
  }));
}

function mould(value: unknown): MouldLabAssessment | null {
  if (!value) return null;
  const m = rec(value);
  return {
    mouldConditionLevel: str(m.mouldConditionLevel),
    airSamplingRequired: flag(m.airSamplingRequired),
    samplingDate: date(m.samplingDate),
    labName: str(m.labName),
    labReportReference: str(m.labReportReference),
    sporeType: str(m.sporeType),
    sporeCountPreRemediation: num(m.sporeCountPreRemediation),
    sporeCountPostRemediation: num(m.sporeCountPostRemediation),
    outdoorBaselineCount: num(m.outdoorBaselineCount),
    clearanceCriterion: str(m.clearanceCriterion),
    iepAssessmentRequired: flag(m.iepAssessmentRequired),
  } as MouldLabAssessment;
}

function storm(value: unknown): StormReportAssessment | null {
  if (!value) return null;
  const s = rec(value);
  return {
    bomEventReference: str(s.bomEventReference),
    windSpeedKmh: num(s.windSpeedKmh),
    eventType: str(s.eventType),
    eventTimestamp: date(s.eventTimestamp),
    roofMaterialType: str(s.roofMaterialType),
    roofDamageAreaM2: num(s.roofDamageAreaM2),
    damagePenetration: str(s.damagePenetration),
    waterIngressPoints: str(s.waterIngressPoints),
    engineerClearanceRequired: flag(s.engineerClearanceRequired),
    emergencyTarpingCompleted: flag(s.emergencyTarpingCompleted),
    emergencyTarpingM2: num(s.emergencyTarpingM2),
    emergencyTarpingTimestamp: date(s.emergencyTarpingTimestamp),
    waterCategory: str(s.waterCategory),
    asbestosRiskFlag: flag(s.asbestosRiskFlag),
  };
}

/** No odour wording and no `detail`: both are the technician's free text. */
function observations(value: unknown): ReportRoomObservation[] {
  return list(value).map(
    (o) =>
      ({
        roomLabel: str(o.roomLabel) ?? "Room",
        kind: str(o.kind) ?? "",
        basis: str(o.basis) ?? "OBSERVED",
        odourIntensity: num(o.odourIntensity),
        odourPattern: str(o.odourPattern),
        areaM2: num(o.areaM2),
        surface: str(o.surface),
        observedAt: date(o.observedAt),
      }) as ReportRoomObservation,
  );
}

/**
 * A photo, with no caption: description, location and room type are all typed
 * by the technician, and the report photo guard captions from them.
 */
function photo(p: Rec): InspectionPhotoRow | null {
  const url = str(p.url);
  if (!url) return null;
  return {
    id: str(p.id) ?? undefined,
    inspectionId: str(p.inspectionId) ?? undefined,
    url,
    thumbnailUrl: str(p.thumbnailUrl),
    mimeType: str(p.mimeType),
  };
}

/** Build the client view from a stored report row. Pure. */
export function toClientReportView(source: unknown): ClientReportView {
  const r = rec(source);
  const user = rec(r.user);
  const client = r.client ? rec(r.client) : null;
  const inspection = r.inspection ? rec(r.inspection) : null;
  const structured = structuredReport(r.detailedReport);
  const incident = rec(structured.incident);
  const classification = rec(structured.classification);

  const structuredWork = workItems(list(structured.scopeItems));
  const scopeItems =
    structuredWork.length > 0
      ? structuredWork
      : workItems([
          ...list(rec(parseJson(r.scopeOfWorksData)).lineItems),
          ...list(inspection?.scopeItems),
        ]);

  const photos = list(inspection?.photos)
    .map(photo)
    .filter((p): p is InspectionPhotoRow => p !== null);
  const counts = rec(inspection?._count);
  const roomObservations = observations(inspection?.roomObservations);
  const inspectionId = str(inspection?.id);
  const materialTargets = rec(inspection?.dryingGoalRecord).materialTargets;
  const liveReadings =
    Array.isArray(inspection?.moistureReadings) && inspection.moistureReadings.length > 0
      ? (inspection.moistureReadings as RelationalMoistureReading[])
      : null;

  return {
    id: str(r.id) ?? "",
    reportNumber: str(r.reportNumber),
    title: str(r.title) ?? "Report",
    status: str(r.status) ?? "",
    hazardType: str(r.hazardType) ?? "Water",
    claimType: str(inspection?.claimType),
    clientName: str(r.clientName) ?? "",
    propertyAddress: str(r.propertyAddress) ?? "",
    propertyPostcode: str(r.propertyPostcode),
    structureType: str(r.structureType),
    buildingAge: num(r.buildingAge),
    inspectionDate: date(r.inspectionDate),
    incidentDate: date(r.incidentDate),
    completionDate: date(r.completionDate),
    createdAt: date(r.createdAt),
    technicianName: str(r.technicianName),
    user: {
      name: str(user.name),
      email: str(user.email),
      businessName: str(user.businessName),
      businessAddress: str(user.businessAddress),
      businessABN: str(user.businessABN),
      businessPhone: str(user.businessPhone),
      businessEmail: str(user.businessEmail),
    },
    workspace: workspaceBusiness(
      user as unknown as Parameters<typeof workspaceBusiness>[0],
    ),
    client: client ? { name: str(client.name) ?? "" } : null,
    waterCategory: str(
      r.waterCategory,
      classification.category,
      incident.waterCategory,
    ),
    waterClass: str(r.waterClass, classification.class, incident.waterClass),
    sourceOfWater: str(r.sourceOfWater, incident.waterSource),
    affectedArea: num(r.affectedArea),
    rooms: rooms(r.scopeAreas, structured),
    moistureReadings: moisture(
      inspection?.moistureReadings,
      materialTargets,
      r.moistureReadings,
      structured,
    ),
    dryingGoalRows: liveReadings
      ? relationalDryingGoalRows(liveReadings, materialTargets)
      : null,
    psychrometricReadings: psychrometric(
      r.psychrometricReadings,
      r.psychrometricAssessment,
    ),
    equipment: readEquipmentDeploymentLog(
      r.equipmentSelection as Parameters<typeof readEquipmentDeploymentLog>[0],
    ),
    mouldAssessment: mould(inspection?.mouldRemediationAssessment),
    stormAssessment: storm(inspection?.stormDamageAssessment),
    roomObservations,
    roomObservationsOmitted: Math.max(
      0,
      (num(counts.roomObservations) ?? 0) - roomObservations.length,
    ),
    scopeItems,
    totalCost: clientTotal(r.totalCost, structured),
    photos,
    photoCount: Math.max(num(counts.photos) ?? 0, photos.length),
    photoBinding:
      inspection && inspectionId
        ? { inspectionId }
        : null,
  };
}

/** Load one report as a client may see it. The caller checks the link first. */
export async function loadClientReportView(
  reportId: string,
): Promise<ClientReportView | null> {
  const report = await prisma.report.findUnique({
    where: { id: reportId },
    select: CLIENT_REPORT_SELECT,
  });
  return report ? toClientReportView(report) : null;
}

/** The view as the report PDF generator takes it. */
export function clientReportPdfData(view: ClientReportView): IICRCReportData {
  return {
    id: view.id,
    reportNumber: view.reportNumber,
    title: view.title,
    clientName: view.clientName || null,
    propertyAddress: view.propertyAddress,
    propertyPostcode: view.propertyPostcode,
    inspectionDate: view.inspectionDate,
    completionDate: view.completionDate,
    waterCategory: view.waterCategory,
    waterClass: view.waterClass,
    sourceOfWater: view.sourceOfWater,
    affectedArea: view.affectedArea,
    hazardType: view.hazardType,
    claimType: view.claimType,
    user: { ...view.user, ...view.workspace },
    client: view.client,
    clientCopy: true,
    moistureReadings: view.moistureReadings,
    dryingGoalRows: view.dryingGoalRows,
    psychrometricReadings: view.psychrometricReadings,
    // Rows already read by the equipment reader, in the keys it reads back.
    equipmentSelection: view.equipment.map((e) => ({
      type: e.type,
      brand: e.brandModel,
      serial: e.serial,
      location: e.location,
      deployedDate: e.date,
    })),
    scopeAreas: view.rooms.map((room) => ({
      roomName: room.name,
      material: room.material,
      category: room.category,
      class: room.class,
      area: room.area,
    })),
    mouldAssessment: view.mouldAssessment,
    stormAssessment: view.stormAssessment,
    roomObservations: view.roomObservations,
    roomObservationsOmitted: view.roomObservationsOmitted,
    clientWork: {
      items: view.scopeItems,
      totalCost: view.totalCost,
    },
  };
}

export interface ClientPagePhoto {
  src: string;
}

/**
 * Photos for a web page, fetched through the report photo guard (RA-7879) and
 * inlined: the storage bucket is private and the page's content policy does
 * not allow its host. Bounded; the rest are counted and are in the PDF.
 */
export async function clientReportPagePhotos(
  view: ClientReportView,
): Promise<{ photos: ClientPagePhoto[]; notShown: number }> {
  if (!view.photoBinding || view.photos.length === 0) {
    return { photos: [], notShown: view.photoCount };
  }
  const prepared = await prepareReportPhotos(
    view.photos.slice(0, MAX_PAGE_PHOTOS),
    { ...view.photoBinding, reportId: view.id },
  );
  const photos: ClientPagePhoto[] = [];
  let bytes = 0;
  for (const p of prepared.photos) {
    bytes += p.bytes.length;
    if (bytes > MAX_PAGE_PHOTO_BYTES) break;
    photos.push({
      src: `data:image/${p.isPng ? "png" : "jpeg"};base64,${Buffer.from(p.bytes).toString("base64")}`,
    });
  }
  return { photos, notShown: Math.max(0, view.photoCount - photos.length) };
}
