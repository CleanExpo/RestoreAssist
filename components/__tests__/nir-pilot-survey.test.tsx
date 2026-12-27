/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const user = vi.hoisted(() => ({ id: "tech-1" }));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: user.id } } }),
}));

import { NirPilotSurvey } from "../nir-pilot-survey";

let save: () => Promise<Response>;
const saves = () =>
  vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST");
const show = () =>
  render(<NirPilotSurvey inspectionId="insp-1" inspectionStatus="COMPLETED" />);

beforeEach(() => {
  localStorage.clear();
  user.id = "tech-1";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? save()
        : new Response(JSON.stringify({ hasResponded: false })),
    ),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  ["is refused", async () => new Response("{}", { status: 500 })],
  ["never arrives", async () => Promise.reject(new Error("offline"))],
])("sends a closed survey again when the first try %s", async (_name, fails) => {
  save = fails;
  show();
  fireEvent.click(await screen.findByLabelText("Dismiss survey"));
  await waitFor(() => expect(saves()).toHaveLength(1));
  cleanup();

  // Next visit: not asked again, and the server is told.
  save = async () => new Response("{}", { status: 201 });
  show();
  await waitFor(() => expect(saves()).toHaveLength(2));
  expect(screen.queryByLabelText("Dismiss survey")).toBeNull();
  expect(JSON.parse(String(saves()[1][1]?.body))).toMatchObject({
    observationType: "technician_survey_dismissed",
    value: 0,
  });
  await waitFor(() => expect(localStorage.length).toBe(0));
});

it("does not close the survey for the next person on the same device", async () => {
  save = async () => new Response("{}", { status: 500 });
  show();
  fireEvent.click(await screen.findByLabelText("Dismiss survey"));
  await waitFor(() => expect(saves()).toHaveLength(1));
  cleanup();
  user.id = "tech-2";
  show();
  expect(await screen.findByLabelText("Dismiss survey")).toBeTruthy();
});
