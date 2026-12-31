import { NextResponse } from "next/server";
import {
  getDemoInspectionApiBody,
  type DemoInspectionGetResource,
} from "@/lib/inspections/demo-inspection-api";

/** Respond with static demo JSON for nested inspection routes, or `null` to continue. */
export function jsonIfDemoInspection(
  inspectionId: string,
  resource: DemoInspectionGetResource,
  userId: string,
): NextResponse | null {
  const body = getDemoInspectionApiBody(inspectionId, resource, userId);
  if (body === null) return null;
  return NextResponse.json(body);
}