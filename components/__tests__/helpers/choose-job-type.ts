import { act, fireEvent, screen } from "@testing-library/react";
import { claimProfileById } from "@/lib/claims/claim-profiles";

/**
 * RA-8899 PR2 (spec §28.3): New Report now asks for the job type first. Tests
 * written before that step choose Water, the type every report used to get,
 * and then carry on exactly as they did.
 */
export async function chooseWaterJobType(): Promise<void> {
  await act(async () =>
    fireEvent.click(screen.getByRole("radio", { name: claimProfileById("WATER").label })),
  );
}

/** Choose Water, then move on to the client step, where these tests start. */
export async function chooseWaterAndContinue(): Promise<void> {
  await chooseWaterJobType();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Next" })));
}
