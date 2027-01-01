import { describe, expect, it } from "vitest";
import { CLIENT_NOT_REACHABLE, textsAfterSwitch } from "../texts-after-switch";

const ON = { on: true, canTurnOn: false };
const client = { phone: "0487 654 678" };

describe("what the page shows after the text switch is saved", () => {
  it("on after turning on", () => {
    expect(textsAfterSwitch({ texts: { on: false, canTurnOn: true }, client }, true)).toEqual(ON);
  });

  it("off, and can be turned on again, after turning off", () => {
    expect(textsAfterSwitch({ texts: ON, client }, false)).toEqual({ on: false, canTurnOn: true });
  });

  it("stays off when the caller cannot see the client: the server would refuse it", () => {
    expect(textsAfterSwitch({ texts: ON }, false)).toEqual({ on: false, canTurnOn: false, reason: CLIENT_NOT_REACHABLE });
  });

  it("off for certain after turning off a job whose texts could not be checked", () => {
    expect(textsAfterSwitch({ texts: { on: null, canTurnOn: false, reason: "We couldn't check" }, client }, false)).toEqual({
      on: false,
      canTurnOn: false,
      reason: expect.stringMatching(/Refresh the page/),
    });
  });

  it("keeps the reason when texts were already refused", () => {
    const refused = { on: false, canTurnOn: false, reason: "This client asked not to receive updates." };
    expect(textsAfterSwitch({ texts: refused, client }, false)).toEqual(refused);
  });
});
