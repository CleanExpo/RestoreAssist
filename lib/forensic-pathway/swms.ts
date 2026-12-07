/**
 * SWMS built only from the controls the operator supplied. It is issued
 * today, never earlier: a date other than today is refused, and when works
 * began before issue the document says so plainly.
 */
import { assertNoPlaceholder } from "./placeholder-guard";

export interface SwmsControlsInput {
  ppe: string[];
  doubleBagMicron?: number;
  vehiclePlasticMicron?: number;
  ozoneRemoval?: boolean;
  sealer?: boolean;
  keyReturn?: boolean;
}

export interface Swms {
  controls: string[];
  issuedOn: string;
  issueNote: string;
}

export function buildSwms(input: {
  controls: SwmsControlsInput;
  /** Today's date, ISO, supplied by the caller (never read inside). */
  today: string;
  issuedOn?: string;
  worksStartedOn?: string;
}): Swms {
  const issuedOn = input.issuedOn ?? input.today;
  if (issuedOn !== input.today) {
    throw new Error(`A SWMS cannot be backdated: it is issued on ${input.today}, not ${issuedOn}`);
  }
  const c = input.controls;
  const controls: string[] = [];
  const ppe = c.ppe.map((p) => p.trim()).filter(Boolean);
  if (ppe.length) controls.push(`PPE: ${ppe.join(", ")}.`);
  if (c.doubleBagMicron) controls.push(`Waste is double bagged in ${c.doubleBagMicron} micron bags.`);
  if (c.vehiclePlasticMicron) {
    controls.push(`The vehicle is lined with ${c.vehiclePlasticMicron} micron plastic for transport.`);
  }
  if (c.ozoneRemoval) controls.push("The ozone unit is removed once treatment ends.");
  if (c.sealer) controls.push("Surfaces are sealed after cleaning.");
  if (c.keyReturn) controls.push("The site key is returned and the door locked on leaving.");
  assertNoPlaceholder("SWMS controls", controls.join("\n"));

  const issueNote =
    input.worksStartedOn && input.worksStartedOn < issuedOn
      ? `Issued on ${issuedOn}, after works began on ${input.worksStartedOn}.`
      : `Issued on ${issuedOn}.`;
  return { controls, issuedOn, issueNote };
}
