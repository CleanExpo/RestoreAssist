/**
 * Review & Submit "Expected Auto-Classification Preview" (NIR technician form).
 *
 * RA-7709: moved out of components/NIRTechnicianInputForm.tsx and routed
 * through classifyInspection, the function the submit route saves with, so
 * the preview shows what will be saved. A technician choice applies only when
 * both category and class are set — the same rule the draft save uses.
 *
 * Areas carry their size in `affectedSquareFootage`, which in the form holds
 * m² (see lib/forms/affected-area-payload.ts).
 */
import { isProgressReading } from "@/lib/iicrc-dry-standards";
import { isMoistureContentUnit } from "@/lib/moisture/units";
import { averagesByScale, type ScaleAverage } from "@/lib/moisture/scale-averages";
import { classifyInspection } from "@/lib/nir-classification-engine";

export interface ClassificationPreviewInput {
  affectedAreas: Array<{
    roomZoneId: string;
    affectedSquareFootage: number;
    waterSource: string;
    timeSinceLoss?: number | null;
  }>;
  moistureReadings: Array<{
    location: string;
    surfaceType: string;
    moistureLevel: number;
    depth: string;
    /** RA-7610: a linked reading is matched to an area by its sketch room. */
    sketchRoomId?: string | null;
    sketchRoom?: { id?: string; name: string } | null;
    /** A return-visit reading's permanent point: its room names the area. */
    point?: { room: string } | null;
    isBaseline?: boolean;
    invalidatedAt?: string | null;
    unit?: string | null;
  }>;
  environmentalData?: {
    ambientTemperature: number;
    humidityLevel: number;
    dewPoint?: number | null;
  } | null;
  manualClassification?: {
    category?: string | null;
    class?: string | null;
  } | null;
}

export interface ClassificationPreview {
  category: string;
  class: string;
  /** One per meter scale, wettest first; the scales are never averaged together. */
  averages: ScaleAverage[];
  totalArea: number;
}

/**
 * The form's readings that say how wet the job is. References, humidity,
 * temperature and withdrawn readings say nothing about it.
 */
const wetnessReadings = (readings: ClassificationPreviewInput["moistureReadings"]) =>
  readings.filter(
    (r) =>
      isMoistureContentUnit(r.unit) &&
      isProgressReading({ isBaseline: r.isBaseline ?? false, invalidatedAt: r.invalidatedAt ?? null }),
  );

/** The average a suggested class is based on: the wettest meter scale's own. */
export function suggestionMoisture(
  readings: ClassificationPreviewInput["moistureReadings"],
): number | undefined {
  return averagesByScale(wetnessReadings(readings))[0]?.average;
}

export function calculateClassificationPreview({
  affectedAreas,
  moistureReadings: allReadings,
  environmentalData,
  manualClassification,
}: ClassificationPreviewInput): ClassificationPreview | null {
  const moistureReadings = wetnessReadings(allReadings);
  if (affectedAreas.length === 0 || moistureReadings.length === 0) {
    return null;
  }

  // RA-7709: the same classifier the submit route saves with.
  const result = classifyInspection({
    affectedAreas: affectedAreas.map((a) => ({
      roomZoneId: a.roomZoneId,
      areaSqm: a.affectedSquareFootage, // misnomer: m² in the form
      waterSource: a.waterSource,
      timeSinceLoss: a.timeSinceLoss,
    })),
    moistureReadings,
    environmentalData: environmentalData ?? null,
    manual: manualClassification,
  });

  const totalArea = affectedAreas.reduce(
    (sum, a) => sum + a.affectedSquareFootage,
    0,
  ); // Already in m²

  return {
    category: result.category,
    class: result.class,
    averages: averagesByScale(moistureReadings),
    totalArea,
  };
}

// ─── Technician choice: resume and draft-save payload (RA-7709) ─────────────

export type ManualChoice = { category: string; class: string };

/**
 * The technician's choice to restore when the form resumes an inspection:
 * the inspection's newest Classification row, when a technician chose it
 * (reviewedBy set — the same signal submit honours). An automatic row is
 * not a choice and restores nothing.
 */
export function resumedManualClassification(inspection: {
  classifications?: Array<{
    category: string;
    class: string;
    reviewedBy?: string | null;
    createdAt?: string | Date;
  }> | null;
}): ManualChoice | null {
  const newest = [...(inspection.classifications ?? [])].sort(
    (a, b) =>
      new Date(b.createdAt ?? 0).getTime() -
      new Date(a.createdAt ?? 0).getTime(),
  )[0];
  return newest?.reviewedBy
    ? { category: newest.category, class: newest.class }
    : null;
}

/**
 * `manualClassification` for the draft-save body:
 * - a complete choice → the choice;
 * - no complete choice, but the form held one this session (restored or
 *   picked, then cleared) → null, an explicit clear;
 * - otherwise → undefined, so the field is left out and the server keeps any
 *   choice recorded elsewhere (for example the job-page classification tab).
 */
export function manualClassificationPayload(
  manual: { category?: string | null; class?: string | null } | null,
  hadChoice: boolean,
): ManualChoice | null | undefined {
  if (manual?.category && manual.class) {
    return { category: manual.category, class: manual.class };
  }
  return hadChoice ? null : undefined;
}
