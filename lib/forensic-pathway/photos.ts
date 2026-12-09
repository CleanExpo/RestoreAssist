/**
 * Photo relevance review. Every photo is reviewed for relevance to the claim
 * and unrelated ones are excluded before the report. A photo not yet reviewed
 * blocks the report. Captions state only what is visible, so a photo with no
 * caption is left out rather than given an invented one.
 */
export interface ForensicPhoto {
  id: string;
  /** Capture time from the phone, ISO 8601 with offset. */
  takenAt: string;
  phase: "before" | "during" | "after";
  /** true = relevant, false = unrelated, null = not reviewed yet. */
  relevant: boolean | null;
  caption: string;
}

export interface PhotoTriage {
  included: ForensicPhoto[];
  excluded: ForensicPhoto[];
  unreviewed: ForensicPhoto[];
  readyForReport: boolean;
}

export function triagePhotos(photos: readonly ForensicPhoto[]): PhotoTriage {
  const included: ForensicPhoto[] = [];
  const excluded: ForensicPhoto[] = [];
  const unreviewed: ForensicPhoto[] = [];
  for (const p of photos) {
    if (p.relevant === null) unreviewed.push(p);
    else if (p.relevant && p.caption.trim()) included.push(p);
    else excluded.push(p);
  }
  included.sort((a, b) => Date.parse(a.takenAt) - Date.parse(b.takenAt));
  return { included, excluded, unreviewed, readyForReport: unreviewed.length === 0 };
}

/** The calendar date written in the capture time's own offset. */
export function captureDate(takenAt: string): string {
  return takenAt.slice(0, 10);
}
