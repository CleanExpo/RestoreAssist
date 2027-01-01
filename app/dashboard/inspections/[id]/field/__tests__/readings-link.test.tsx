// @vitest-environment jsdom
/**
 * RA-9200: "Add baseline" and "Add reading" link to this page's #readings, the
 * one form that can mark a reading as the baseline or a monitoring point.
 */
import "@testing-library/jest-dom/vitest";
import { Suspense } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ back: vi.fn() }) }));
vi.mock("@/components/mobile/MobileNav", () => ({ MobileNav: () => null }));
vi.mock("@/components/inspection/SiteVisitPanel", () => ({
  SiteVisitPanel: () => <p>visit panel</p>,
}));

import FieldModePage from "../page";

let answer: () => void;

async function open(hash: string, claimType: string | null) {
  window.history.replaceState(
    null,
    "",
    `/dashboard/inspections/job/field${hash}`,
  );
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const inspection = {
    id: "job",
    inspectionNumber: "N-1",
    propertyAddress: "1 Synthetic St",
    status: "DRAFT",
    claimType,
    photos: [],
    moistureReadings: [],
    classifications: [],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      await held;
      return Response.json(
        url.endsWith("/voice/checklist") ? { items: [] } : { inspection },
      );
    }),
  );
  const params = Promise.resolve({ id: "job" });
  await act(async () => {
    render(
      <Suspense fallback={null}>
        <FieldModePage params={params} />
      </Suspense>,
    );
  });
}

async function loaded() {
  await act(async () => {
    answer();
  });
  await screen.findByText("1 Synthetic St");
}

const goTo = (hash: string) =>
  act(async () => {
    window.history.replaceState(null, "", hash);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });

const form = () => screen.queryByRole("button", { name: "Baseline ref" });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("field page #readings", () => {
  it("opens on the readings form, with both marks on it", async () => {
    await open("#readings", "WATER");
    await loaded();
    expect(form()).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Monitoring point" }),
    ).toBeInTheDocument();
  });

  it("opens the form when only the hash changes", async () => {
    await open("#checklist", "WATER");
    await loaded();
    expect(form()).not.toBeInTheDocument();
    await goTo("#readings");
    expect(form()).toBeInTheDocument();
  });

  it("keeps the choice when the hash changes before the job has loaded", async () => {
    await open("#visit", "WATER");
    await goTo("#readings");
    await loaded();
    expect(form()).toBeInTheDocument();
  });

  it("opens the form for a job with no claim type, which is graded as water", async () => {
    await open("#readings", null);
    await loaded();
    expect(form()).toBeInTheDocument();
  });

  it("without the link, a job with no claim type opens on the checklist as before", async () => {
    await open("", null);
    await loaded();
    expect(form()).not.toBeInTheDocument();
  });

  it.each(["#readings", ""])(
    "a fire job stays on the checklist (%s)",
    async (hash) => {
      await open(hash, "FIRE");
      await loaded();
      expect(form()).not.toBeInTheDocument();
      await goTo("#readings");
      expect(form()).not.toBeInTheDocument();
      expect(
        screen.getByText(/moisture readings are not required/),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: /Moisture/ }),
      ).not.toBeInTheDocument();
    },
  );
});
