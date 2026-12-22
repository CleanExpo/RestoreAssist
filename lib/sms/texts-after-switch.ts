/** What the job page shows about texts (lib/sms/text-permission.ts decides it). */
export interface TextsShown {
  /** A text would go if the technician tapped the button. Null when that could not be checked. */
  on: boolean | null;
  /** Off, and the switch would be accepted. */
  canTurnOn: boolean;
  /** Why texts are off, when it is not just the switch, or that they could not be checked. */
  reason?: string;
}

/** The caller may manage the job but not see the client linked to it. */
export const CLIENT_NOT_REACHABLE =
  "You can't text this client. Link a client of your business to this job first.";

/** The page after the server accepted a change to the switch, without a reload. */
export function textsAfterSwitch(
  before: { texts?: TextsShown; client?: { phone: string | null } | null },
  on: boolean,
): TextsShown | undefined {
  if (on) return { on: true, canTurnOn: false };
  // Off for certain now. What turning them on would need is still not known.
  if (before.texts?.on === null) {
    return { on: false, canTurnOn: false, reason: "Refresh the page to turn them on again." };
  }
  // Already refused for another reason: turning the switch off does not change it.
  if (!before.texts?.on && !before.texts?.canTurnOn) return before.texts;
  return before.client?.phone
    ? { on: false, canTurnOn: true }
    : { on: false, canTurnOn: false, reason: CLIENT_NOT_REACHABLE };
}
