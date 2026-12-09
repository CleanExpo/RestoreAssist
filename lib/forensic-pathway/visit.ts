/**
 * A lightweight scheduled visit for a forensic job: a date, a purpose and a
 * reminder, with no NIR field form. The title is built from a fixed list of
 * purposes so nothing free-typed (and no client detail) lands in a title.
 */
export const VISIT_PURPOSES = {
  equipment_removal: "equipment removal",
  sealing: "sealing",
  after_photos: "after photos",
  claim_finalisation: "claim finalisation",
} as const;

export type VisitPurpose = keyof typeof VISIT_PURPOSES;

export interface ScheduledVisit {
  title: string;
  date: string;
  startTime: string;
  purpose: VisitPurpose;
  requiresFieldForm: false;
  reminder: {
    dueOn: string;
    channel: "in_app";
    notifiesClient: false;
  };
}

function dayBefore(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

export function buildScheduledVisit(input: {
  date: string;
  startTime: string;
  purpose: VisitPurpose;
}): ScheduledVisit {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date) || Number.isNaN(Date.parse(input.date))) {
    throw new Error("Visit date must be YYYY-MM-DD");
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.startTime)) {
    throw new Error("Visit start time must be HH:MM");
  }
  const label = VISIT_PURPOSES[input.purpose];
  if (!label) throw new Error("Unknown visit purpose");
  return {
    title: `Return visit: ${label}`,
    date: input.date,
    startTime: input.startTime,
    purpose: input.purpose,
    requiresFieldForm: false,
    reminder: { dueOn: dayBefore(input.date), channel: "in_app", notifiesClient: false },
  };
}
