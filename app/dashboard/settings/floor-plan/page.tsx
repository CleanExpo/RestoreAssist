import type { Metadata } from "next";
import { PropertyLayoutSettings } from "@/components/settings/PropertyLayoutSettings";

export const metadata: Metadata = { title: "Floor plans and property layout" };

/**
 * How a job gets its layout (address to layout, 17/12/2026). Replaces the old
 * redirect to the add-ons page now that the free sources need explaining.
 */
export default function FloorPlanSettingsPage() {
  return (
    <div className="mx-auto max-w-3xl space-y-6 p-6">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold">Floor plans and property layout</h1>
        <p className="text-sm text-muted-foreground">
          Every job can start with a layout, at no cost to you. Pick whichever
          fits the job. Each one becomes your own plan, drawn up as rooms you
          can edit.
        </p>
      </header>
      <PropertyLayoutSettings />
    </div>
  );
}
