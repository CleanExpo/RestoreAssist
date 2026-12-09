import type { Metadata } from "next";
import { LeadBoard } from "./LeadBoard";

export const metadata: Metadata = { title: "Pipeline" };

/** RA-8011 Slice C: the lead pipeline board. */
export default function LeadsPage() {
  return <LeadBoard />;
}
