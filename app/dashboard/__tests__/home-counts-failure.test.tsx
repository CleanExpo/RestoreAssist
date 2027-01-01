// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";

const auth = vi.hoisted(() => ({
  session: {
    user: { id: "owner", email: "o@example.test", name: "Owner", role: "ADMIN", organizationId: "org-a" },
    expires: "2099-01-01",
  } as Session,
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: auth.session, status: "authenticated", update: vi.fn() }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("react-hot-toast", () => ({ default: { success: vi.fn() } }));
vi.mock("@/components/dashboard/TechLicenceBanner", () => ({ TechLicenceBanner: () => null }));
vi.mock("@/components/dashboard/InboundJobAlert", () => ({ InboundJobAlert: () => null }));
vi.mock("@/components/onboarding/BasicReportWithoutKeyCta", () => ({ BasicReportWithoutKeyCta: () => null }));
vi.mock("@/components/SessionMetadataCard", () => ({ EvaluatorScoreBadge: () => null }));

import DashboardPage from "../page";

const json = (body: unknown, status = 200) => Response.json(body, { status });
const responses: Record<string, () => Response> = {};

beforeEach(() => {
  responses["/api/workspace/status"] = () =>
    json({ hasWorkspace: true, status: "READY", ready: true, workspaceId: "w" });
  // The lists hold a capped page; each holds one row here.
  responses["/api/reports"] = () =>
    json({ reports: [{ id: "r", title: "Report", status: "DRAFT", createdAt: "2026-10-01T00:00:00Z" }] });
  responses["/api/inspections"] = () => json({ inspections: [] });
  responses["/api/invoices"] = () => json({ invoices: [{ id: "i", invoiceNumber: "INV-1", status: "SENT" }] });
  responses["/api/operations/completeness-inbox"] = () => json({ data: [], checked: 0, totalActive: 0, skipped: 0 });
  responses["/api/operations/appointments-calendar"] = () => json({ data: [] });
  responses["/api/dashboard/home-counts"] = () =>
    json({ activeJobs: 125, openReports: 245, awaitingPayment: 325, clients: 425, mayViewMoney: true });
  // RA-8665: the home page shows the add-on packs; an empty catalogue keeps
  // their own load state out of these resource tests.
  responses["/api/addons/catalog"] = () => json({ addons: [], owned: [] });
  // The evening summary card hides itself on a refusal; these tests are about the counts.
  responses["/api/owner-summary"] = () => json({ error: "Forbidden" }, 403);
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => Promise.resolve(responses[url.split("?")[0]]())),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("home figures (RA-8146)", () => {
  it("shows server totals, not the length of a capped list", async () => {
    render(<DashboardPage />);
    // RA-9200: Today states the totals once, in words, in place of the header
    // chips and the pipeline strip that repeated them.
    expect(await screen.findByText("125 inspections not closed.")).toBeInTheDocument();
    expect(screen.getByText("Jobs still on site")).toBeInTheDocument();
    expect(screen.getByText("245 reports still in draft or review.")).toBeInTheDocument();
    expect(screen.getByText("325 invoices not paid.")).toBeInTheDocument();
  });

  it("shows a failed counts read as unavailable, never as 0, and says so", async () => {
    responses["/api/dashboard/home-counts"] = () =>
      json({ error: { code: "INTERNAL", message: "Internal server error", eventId: "e1" } }, 500);
    render(<DashboardPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Something went wrong on our side");
    expect(screen.getByRole("alert")).toHaveTextContent("Could not check open jobs and reports");
    expect(screen.getByTestId("today-counts")).not.toHaveTextContent(/\b[01]\b|No open jobs/);
    // RA-9200: nothing says this person may see money, so none shows.
    expect(screen.queryByText(/not paid/)).not.toBeInTheDocument();
    expect(screen.queryByText("Unpaid invoices")).not.toBeInTheDocument();
  });

  it("does not take a malformed counts response for a real figure", async () => {
    responses["/api/dashboard/home-counts"] = () => json({ activeJobs: "lots" });
    render(<DashboardPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not check open jobs and reports");
    expect(screen.queryByText(/not closed/)).not.toBeInTheDocument();
  });
});

describe("home page for a technician (RA-8494)", () => {
  beforeEach(() => {
    // What the routes now answer a USER inside a business.
    responses["/api/dashboard/home-counts"] = () =>
      json({ activeJobs: 125, openReports: 245, awaitingPayment: null, clients: 425, mayViewMoney: false });
    responses["/api/invoices"] = () =>
      json({ error: { code: "FORBIDDEN", message: "Only an owner or manager can see prices" } }, 403);
  });

  it("shows the job figures with no failure banner and no money sections", async () => {
    render(<DashboardPage />);
    expect(await screen.findByText("125 inspections not closed.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(/not paid/)).not.toBeInTheDocument();
    expect(screen.queryByText("Money outstanding")).not.toBeInTheDocument();
    expect(screen.queryByText("Unpaid invoices")).not.toBeInTheDocument();
  });
});
