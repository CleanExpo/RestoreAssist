// @vitest-environment jsdom
/**
 * RA-8229 — a moisture-meter photo becomes a recorded reading beside the
 * drying workflow. The drying monitoring page carries the meter photo
 * capture (moisture mode) for its own job, and reloads the drying log once
 * the technician accepts a reading, so the new reading shows without leaving
 * the page. The capture itself (photo, vision read, confirm, save) is tested
 * on MeterPhotoCapture.
 */
import { Suspense } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const capture = vi.hoisted(() => ({
  props: [] as Array<{ inspectionId: string; mode: string }>,
}));
vi.mock("@/components/inspection/MeterPhotoCapture", () => ({
  MeterPhotoCapture: (props: {
    inspectionId: string;
    mode: string;
    onReadingAccepted?: () => void;
    onReadingInFlight?: (inFlight: boolean) => void;
  }) => {
    capture.props.push({ inspectionId: props.inspectionId, mode: props.mode });
    return (
      <>
        <button type="button" onClick={() => props.onReadingAccepted?.()}>
          Accept meter reading
        </button>
        <button type="button" onClick={() => props.onReadingInFlight?.(true)}>Send</button>
        <button type="button" onClick={() => props.onReadingInFlight?.(false)}>Sent</button>
      </>
    );
  },
}));

const panel = vi.hoisted(() => ({ saving: false as boolean | undefined }));
vi.mock("@/components/inspection/DryingGoalPanel", () => ({
  default: (props: { savingReading?: boolean }) => {
    panel.saving = props.savingReading;
    return null;
  },
}));

import MonitoringPage from "../page";

const report = {
  inspectionId: "job-1",
  inspectionNumber: "NIR-1",
  propertyAddress: "1 Test St",
  technicianName: null,
  iicrcReference: "IICRC S500",
  totalDaysMonitored: 0,
  currentAvgMoisture: null,
  overallDryingStatus: "in_progress",
  dailyLogs: [],
};

let reportFetches = 0;
let offline = false;

beforeEach(() => {
  reportFetches = 0;
  offline = false;
  capture.props.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/monitoring-report")) reportFetches += 1;
      if (offline) throw new TypeError("Failed to fetch");
      return {
        ok: true,
        status: 200,
        json: async () => ({ report }),
      } as Response;
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function renderPage() {
  const params = Promise.resolve({ id: "job-1" });
  await act(async () => {
    render(
      <Suspense fallback={null}>
        <MonitoringPage params={params} />
      </Suspense>,
    );
  });
  await screen.findByText("Add a reading from a meter photo");
}

describe("RA-8229 photo-to-reading on the drying monitoring page", () => {
  it("offers the meter photo capture for this job, in moisture mode", async () => {
    await renderPage();
    expect(capture.props.at(-1)).toEqual({
      inspectionId: "job-1",
      mode: "moisture",
    });
  });

  it("holds the sign-off while a reading is sent, then reloads even if its photo fails (RA-8804)", async () => {
    await renderPage();
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Send" })));
    expect(panel.saving).toBe(true);
    expect(reportFetches).toBe(1);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Sent" })));
    expect(panel.saving).toBe(false);
    await vi.waitFor(() => expect(reportFetches).toBe(2));
  });

  it("holds the sign-off until every photo sent has landed (RA-8804)", async () => {
    await renderPage();
    const click = (name: string) => act(async () => void fireEvent.click(screen.getByRole("button", { name })));
    await click("Send");
    await click("Send");
    await click("Sent");
    expect(panel.saving).toBe(true);
    await click("Sent");
    expect(panel.saving).toBe(false);
  });

  it("keeps the photo on screen when the reload fails, and offers another try (RA-8804)", async () => {
    await renderPage();
    const photo = screen.getByRole("button", { name: "Send" });
    offline = true;
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Sent" })));
    expect((await screen.findByRole("alert")).textContent).toContain("may be out of date");
    expect(screen.getByRole("button", { name: "Send" })).toBe(photo);
    offline = false;
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Try again" })));
    await vi.waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("reloads the drying log after a reading is accepted", async () => {
    await renderPage();
    expect(reportFetches).toBe(1);

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Accept meter reading" }),
      );
    });

    await vi.waitFor(() => expect(reportFetches).toBe(2));
  });
});
