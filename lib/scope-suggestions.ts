/**
 * The scope items a submitted job still needs suggesting.
 *
 * A checklist, the equipment calculator or the technician may have put the same
 * work on the job already, under another name. Adding it again charges for it
 * twice, and an item they took off or set to nothing was taken off on purpose.
 */
import { resolveScopeItemType } from "@/lib/nir-cost-estimation";
import {
  determineScopeItems,
  type ScopeDeterminationInput,
  type ScopeItem,
} from "@/lib/nir-scope-determination";

export interface ScopedAlready {
  itemType: string;
  quantity: number | null;
  isSelected: boolean;
  areaId: string | null;
  roomId: string | null;
  /** The drawn room it is for, which an area goes by the name of. */
  sketchRoom?: { name: string } | null;
}

/** An affected area as the scope is worked out from it, with the records it goes by. */
export type PlacedArea = ScopeDeterminationInput["affectedAreas"][number] & {
  id: string;
  roomId?: string | null;
};

/** Another way of doing the same job, priced at a rate of its own. */
const SAME_WORK: Record<string, string> = {
  desiccant_dehumidifier: "install_dehumidification",
  extract_standing_water_truck: "extract_standing_water",
};

function workOf(itemType: string): string {
  const type = resolveScopeItemType(itemType);
  return SAME_WORK[type] ?? type;
}

const plain = (name: string) => name.trim().toLowerCase();

export function suggestScopeItems(
  input: Omit<ScopeDeterminationInput, "affectedAreas"> & { affectedAreas: PlacedArea[] },
  existing: ScopedAlready[],
): ScopeItem[] {
  return determineScopeItems(input).flatMap((suggested) => {
    const work = workOf(suggested.itemType);
    const already = existing.filter((item) => workOf(item.itemType) === work);
    if (already.length === 0) return [suggested];
    // Work that isn't measured by area is done once for the whole job.
    if (suggested.quantity == null) return [];

    // An item for one room leaves the other rooms to do. One that names no
    // room, or a room that isn't among these, is taken to be all of it.
    const done = new Set<string>();
    for (const item of already) {
      const area = input.affectedAreas.find(
        ({ id, roomId, roomZoneId }) =>
          id === item.areaId ||
          (roomId && roomId === item.roomId) ||
          (item.sketchRoom && plain(roomZoneId) === plain(item.sketchRoom.name)),
      );
      if (!area) return [];
      done.add(area.id);
    }
    const left = input.affectedAreas.filter(({ id }) => !done.has(id));
    if (left.length === 0) return [];
    return determineScopeItems({ ...input, affectedAreas: left }).filter(
      (item) => item.itemType === suggested.itemType,
    );
  });
}
