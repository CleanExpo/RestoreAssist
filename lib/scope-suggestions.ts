/**
 * The scope items a submitted job still needs suggesting.
 *
 * A checklist, the equipment calculator or the technician may have put the same
 * work on the job already, under another name. Adding it again charges for it
 * twice, and an item they took off or set to nothing was taken off on purpose.
 */
import { isMeasured, workOf } from "@/lib/nir-cost-estimation";
import {
  determineScopeItems,
  type ScopeDeterminationInput,
  type ScopeItem,
} from "@/lib/nir-scope-determination";

export interface ScopedAlready {
  itemType: string;
  quantity: number | null;
  unit: string | null;
  isSelected: boolean;
  areaId: string | null;
  roomId: string | null;
  sketchRoomId: string | null;
  /** The drawn room it is for, which an area goes by the name of. */
  sketchRoom?: { name: string } | null;
}

/** An affected area as the scope is worked out from it, with the records it goes by. */
export type PlacedArea = ScopeDeterminationInput["affectedAreas"][number] & {
  id: string;
  roomId?: string | null;
};

const plain = (name: string) => name.trim().toLowerCase();

/**
 * The areas an item is for, by the surest thing it says: the area's own record,
 * then the room's, then the drawn room's name. All of them when it names none.
 * An item for a room that is no longer on the job leaves these rooms to do.
 */
function areasOf(item: ScopedAlready, areas: PlacedArea[]): PlacedArea[] {
  if (!item.areaId && !item.roomId && !item.sketchRoomId) return areas;
  const { sketchRoom } = item;
  for (const is of [
    (area: PlacedArea) => area.id === item.areaId,
    (area: PlacedArea) => area.roomId != null && area.roomId === item.roomId,
    (area: PlacedArea) => sketchRoom != null && plain(area.roomZoneId) === plain(sketchRoom.name),
  ]) {
    const found = areas.filter(is);
    if (found.length > 0) return found;
  }
  return [];
}

export function suggestScopeItems(
  input: Omit<ScopeDeterminationInput, "affectedAreas"> & { affectedAreas: PlacedArea[] },
  existing: ScopedAlready[],
): ScopeItem[] {
  // Work still to be confirmed has an item for each room, so one kind can be suggested
  // several times. What is left of it is worked out once, or it's charged for each time.
  const workedOut = new Set<string>();
  return determineScopeItems(input).flatMap((suggested) => {
    const work = workOf(suggested.itemType);
    const already = existing.filter((item) => workOf(item.itemType) === work);
    // Work that isn't measured by area is done once for the whole job.
    if (suggested.quantity == null) return already.length > 0 ? [] : [suggested];

    // A checklist's "1 job" says the work is needed, not how much of it there
    // is. What is measured here is added, and priced in its place.
    const settled = already.filter((item) => !item.isSelected || isMeasured(item));
    const done = new Set(settled.flatMap((item) => areasOf(item, input.affectedAreas)));
    if (done.size === 0) return [suggested];
    if (workedOut.has(suggested.itemType)) return [];
    workedOut.add(suggested.itemType);
    const left = input.affectedAreas.filter((area) => !done.has(area));
    if (left.length === 0) return [];
    return determineScopeItems({ ...input, affectedAreas: left }).filter(
      (item) => item.itemType === suggested.itemType,
    );
  });
}
