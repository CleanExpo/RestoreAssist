// @vitest-environment jsdom
/**
 * RA-8667 review round 3: AccountScope is the one owner of "billing state
 * belongs to one signed-in account". These tests fail if a new account keeps
 * the old mount's state, if async work cannot tell its account has gone, or
 * if a hook that holds account state can be used outside the scope.
 */
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { sessionRef } = vi.hoisted(() => ({
  sessionRef: { current: { data: { user: { id: "acct_a" } } } as unknown },
}));
vi.mock("next-auth/react", () => ({ useSession: () => sessionRef.current }));

import {
  AccountScope,
  OUTSIDE_SCOPE_MESSAGE,
  useScopedAccountId,
  useStillCurrent,
} from "../account-scope";
import { useAddonVerdict } from "../useAddonVerdict";

const signIn = (id: string) => {
  sessionRef.current = { data: { user: { id } } };
};

let mounts = 0;
let lastStillCurrent: (() => boolean) | null = null;
function Holder() {
  const id = useScopedAccountId();
  const [mount] = useState(() => ++mounts);
  lastStillCurrent = useStillCurrent();
  return <p data-testid="holder">{`${id}:${mount}`}</p>;
}

afterEach(() => {
  signIn("acct_a");
  mounts = 0;
  lastStillCurrent = null;
  vi.restoreAllMocks();
});

describe("AccountScope", () => {
  it("keeps state for the same account and starts fresh for a new one", () => {
    const view = render(
      <AccountScope>
        <Holder />
      </AccountScope>,
    );
    expect(screen.getByTestId("holder")).toHaveTextContent("acct_a:1");
    view.rerender(
      <AccountScope>
        <Holder />
      </AccountScope>,
    );
    expect(screen.getByTestId("holder")).toHaveTextContent("acct_a:1");

    signIn("acct_b");
    view.rerender(
      <AccountScope>
        <Holder />
      </AccountScope>,
    );
    expect(screen.getByTestId("holder")).toHaveTextContent("acct_b:2");
  });

  it("tells work started under the old account that it is no longer current", () => {
    const view = render(
      <AccountScope>
        <Holder />
      </AccountScope>,
    );
    const firstMount = lastStillCurrent!;
    expect(firstMount()).toBe(true);
    signIn("acct_b");
    view.rerender(
      <AccountScope>
        <Holder />
      </AccountScope>,
    );
    expect(firstMount()).toBe(false);
    expect(lastStillCurrent!()).toBe(true);
  });

  it("refuses account billing state outside the scope", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    function Verdict() {
      useAddonVerdict("PAYMENTS");
      return null;
    }
    function Still() {
      useStillCurrent();
      return null;
    }
    expect(() => render(<Holder />)).toThrow(OUTSIDE_SCOPE_MESSAGE);
    expect(() => render(<Verdict />)).toThrow(OUTSIDE_SCOPE_MESSAGE);
    expect(() => render(<Still />)).toThrow(OUTSIDE_SCOPE_MESSAGE);
  });
});
