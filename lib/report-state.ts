/** The state a job is in, read from its address. */
import { stateFromPostcode } from "@/lib/anz/postcode-state";

const STATES: Record<string, string> = {
  "new south wales": "NSW",
  victoria: "VIC",
  queensland: "QLD",
  "western australia": "WA",
  "south australia": "SA",
  tasmania: "TAS",
  "northern territory": "NT",
  "australian capital territory": "ACT",
};
const STATE_AT_END = new RegExp(
  `\\b(${[...Object.values(STATES), ...Object.keys(STATES)].join("|")})[\\s,.]*(?:\\d{4})?[\\s,.]*$`,
  "i",
);
/** The country, but not the end of Western or South Australia. */
const COUNTRY_AT_END = /(?<!\b(?:western|south)\s*)[\s,.]+(?:Australia|AUS?)[\s,.]*$/i;
/** Localities named after the queen, not the state. Port Victoria is in South Australia. */
const VICTORIA_LOCALITY = /\b(?:mount|mt\.?|port|lake)\s+victoria[\s,.\d]*$/i;

/**
 * The state a job is in. An address names it at the end, beside the postcode:
 * a state earlier on is a street or suburb (Victoria Street, Brisbane QLD).
 * Without one, an Australian business's postcode decides, the address's own
 * before the one stored beside it, which can be out of date. A New Zealand
 * postcode can match an Australian one, so it never does. Mount Victoria names
 * no state: only its postcode can.
 */
export function reportState(report: {
  propertyAddress: string | null;
  propertyPostcode: string | null;
  country?: string | null;
}): string | null {
  const address = (report.propertyAddress ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(COUNTRY_AT_END, "");
  const named = address.match(STATE_AT_END)?.[1].toLowerCase();
  if (named && !VICTORIA_LOCALITY.test(address)) return STATES[named] ?? named.toUpperCase();
  if ((report.country ?? "AU") !== "AU") return null;
  return (
    stateFromPostcode(address.match(/\b(\d{4})[\s,.]*$/)?.[1]) ??
    stateFromPostcode(report.propertyPostcode) ??
    null
  );
}
