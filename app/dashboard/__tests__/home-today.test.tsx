// @vitest-environment jsdom
/**
 * RA-9200: the home page opens on what to do next, and never claims more than
 * it read. Renders the real page; only the network and the notices are faked.
 */
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";

const auth = vi.hoisted(() => ({
  session: null as unknown as Session,
  replace: vi.fn(),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: auth.session, status: "authenticated", update: vi.fn() }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: auth.replace, push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/dashboard",
}));
vi.mock("react-hot-toast", () => ({ default: { success: vi.fn() } }));
vi.mock("@/components/dashboard/TechLicenceBanner", () => ({ TechLicenceBanner: () => null }));
vi.mock("@/components/dashboard/InboundJobAlert", () => ({ InboundJobAlert: () => null }));
vi.mock("@/components/onboarding/BasicReportWithoutKeyCta", () => ({ BasicReportWithoutKeyCta: () => null }));
vi.mock("@/components/SessionMetadataCard", () => ({ EvaluatorScoreBadge: () => null }));

import DashboardPage from "../page";
import { SimpleWorkspaceContext } from "../simple-workspace-context";

const EMPTY = "Nothing needs you right now";
const json = (body: unknown, status = 200) => Response.json(body, { status });
const failure = (status = 500) =>
  json({ error: { code: "INTERNAL", message: "Internal server error", eventId: "e1" } }, status);

const CALENDAR = "/api/operations/appointments-calendar";
const INBOX = "/api/operations/completeness-inbox";
const COUNTS = "/api/dashboard/home-counts";

const responses: Record<string, () => Response | Promise<Response>> = {};
let fetchMock: ReturnType<typeof vi.fn>;
const asked = (path: string) =>
  fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith(path));

function signIn(role: string, name: string | null = "Robin Example") {
  auth.session = {
    user: { id: `u-${role}`, email: "r@example.test", name, role, organizationId: "org" },
    expires: "2099-01-01",
  } as Session;
}

const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const aVisit = {
  id: "v1",
  title: "Monitoring visit",
  startsAt: inHours(-0.1),
  endsAt: inHours(2),
  status: "SCHEDULED",
  inspectionId: "job-visit",
  inspectionNumber: "N-1",
  propertyAddress: "12 Wattle Street",
};
const aGap = {
  inspectionId: "job-gap",
  inspectionNumber: "N-2",
  propertyAddress: "27 Jacaranda Avenue",
  status: "CLASSIFIED",
  blocking: ["s500", "baseline"],
  daysIdle: 4,
};
const inbox = (data: unknown[], checked: number, totalActive: number, skipped = 0) => () =>
  json({ data, checked, totalActive, skipped });
const counts = (over = {}) => () =>
  json({ activeJobs: 0, openReports: 0, awaitingPayment: 0, clients: 1, mayViewMoney: true, ...over });

beforeEach(() => {
  window.localStorage.clear();
  auth.replace.mockClear();
  signIn("ADMIN");
  for (const key of Object.keys(responses)) delete responses[key];
  // A business with past work and nothing waiting: everything read and empty.
  Object.assign(responses, {
    "/api/workspace/status": () => json({ hasWorkspace: true, status: "READY", ready: true, workspaceId: "w", workspaceName: "Example Restoration" }),
    "/api/reports": () => json({ reports: [{ id: "r", title: "Old report", clientName: "Jordan", status: "COMPLETED", createdAt: "2026-10-01T00:00:00Z" }] }),
    "/api/inspections": () => json({ inspections: [] }),
    "/api/invoices": () => json({ invoices: [] }),
    "/api/addons/catalog": () => json({ addons: [], owned: [] }),
    "/api/user/experience-mode": () => json({ experienceMode: "APPRENTICE" }),
    "/api/owner-summary": () => json({}, 403),
    [CALENDAR]: () => json({ data: [] }),
    [INBOX]: inbox([], 0, 0),
    [COUNTS]: counts(),
  });
  fetchMock = vi.fn((url: string) => {
    const path = String(url).split("?")[0];
    if (!responses[path]) throw new Error(`Unexpected request: ${path}`);
    return Promise.resolve(responses[path]());
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const today = () => screen.getByRole("region", { name: "Today" });

describe("what Today shows", () => {
  beforeEach(() => {
    responses[CALENDAR] = () => json({ data: [aVisit] });
    responses[INBOX] = inbox([aGap], 5, 5);
    responses[COUNTS] = counts({ activeJobs: 5, openReports: 4, awaitingPayment: 1 });
  });

  it("leads with the visit, then the job with missing details, each linked to its own place", async () => {
    render(<DashboardPage />);
    expect(await within(today()).findByText("12 Wattle Street")).toBeInTheDocument();
    expect(within(today()).getByRole("link", { name: "Open job" })).toHaveAttribute(
      "href",
      "/dashboard/inspections/job-visit",
    );
    const gap = await within(today()).findByRole("link", { name: /27 Jacaranda Avenue/ });
    expect(gap).toHaveTextContent("Missing: Water category and class, baseline moisture");
    expect(gap).toHaveAttribute("href", "/dashboard/inspections/job-gap?tab=classification");
    expect(within(today()).getByText("1 invoice not paid.")).toBeInTheDocument();
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument();
  });

  /** The order the page is read and tabbed through, which is the DOM order. */
  const slots = () =>
    [...today().querySelectorAll("[data-testid^='today-']")].map((el) =>
      el.getAttribute("data-testid"),
    );

  it("phone: visit, missing details, then the open work", async () => {
    render(<DashboardPage />);
    await within(today()).findByText("12 Wattle Street");
    expect(slots()).toEqual(["today-visit", "today-gaps", "today-counts"]);
    const heading = (id: string) => within(screen.getByTestId(id)).getByRole("heading");
    expect(heading("today-gaps")).toHaveTextContent("Needs you");
    expect(heading("today-counts")).toHaveTextContent("Still open");
  });

  it("wide screen: down the left column, then the right, with nothing drawn twice", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(min-width: 64rem)",
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    render(<DashboardPage />);
    await within(today()).findByText("5 inspections not closed.");
    await within(today()).findByRole("link", { name: /27 Jacaranda Avenue/ });
    expect(slots()).toEqual(["today-visit", "today-counts", "today-gaps"]);
    const links = within(today()).getAllByRole("link").map((a) => a.getAttribute("href"));
    expect(links).toHaveLength(5);
    expect(new Set(links).size).toBe(5);
  });

  it("comes before the add-ons, the Simple panel and the detail", async () => {
    render(
      <SimpleWorkspaceContext.Provider value={{ switchToAdvanced: vi.fn(), switching: false }}>
        <DashboardPage />
      </SimpleWorkspaceContext.Provider>,
    );
    await within(today()).findByText("12 Wattle Street");
    const order = ["Today", "Add-Ons", "Simple workspace", "Quick actions"].map(
      (name) => screen.getByRole("region", { name }),
    );
    for (let i = 1; i < order.length; i++) {
      expect(
        order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
  });

  it("states each figure once and says what it checked", async () => {
    render(<DashboardPage />);
    expect(await within(today()).findByText("Checked 5 of 5 jobs.")).toBeInTheDocument();
    expect(screen.getAllByText(/inspections not closed/)).toHaveLength(1);
    expect(screen.queryByText("Pipeline")).not.toBeInTheDocument();
  });

  it("shows the visit and the counts while the inbox is still being read", async () => {
    responses[INBOX] = () => new Promise(() => {});
    render(<DashboardPage />);
    expect(await within(today()).findByText("12 Wattle Street")).toBeInTheDocument();
    expect(await within(today()).findByText("5 inspections not closed.")).toBeInTheDocument();
    expect(within(today()).getByTestId("today-gaps")).toHaveAttribute("aria-busy", "true");
  });

  it("sends this device's own day to the calendar", async () => {
    render(<DashboardPage />);
    await within(today()).findByText("12 Wattle Street");
    const query = new URL(asked(CALENDAR)[0], "http://x").searchParams;
    const from = new Date(query.get("from")!);
    const to = new Date(query.get("to")!);
    expect([from.getHours(), from.getMinutes()]).toEqual([0, 0]);
    expect([to.getHours(), to.getMinutes()]).toEqual([23, 59]);
    expect(from.toDateString()).toBe(new Date().toDateString());
  });
});

describe("never claiming more than was read", () => {
  it("says nothing needs you only when every source was read, empty and complete", async () => {
    render(<DashboardPage />);
    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
  });

  it.each([
    [CALENDAR, "today's visits"],
    [INBOX, "jobs for missing details"],
    [COUNTS, "open jobs and reports"],
  ])("a failed %s says it could not check, keeps the rest, and retries alone", async (path, what) => {
    const good = responses[path];
    responses[path] = () => failure();
    render(<DashboardPage />);
    const alert = await within(today()).findByRole("alert");
    expect(alert).toHaveTextContent(`Could not check ${what}`);
    for (const id of ["today-visit", "today-gaps", "today-counts"]) {
      await waitFor(() => expect(screen.getByTestId(id)).toHaveAttribute("aria-busy", "false"));
    }
    expect(within(today()).getAllByRole("alert")).toHaveLength(1);
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument();

    const before = fetchMock.mock.calls.length;
    responses[path] = good;
    fireEvent.click(within(alert).getByRole("button", { name: `Retry ${what}` }));
    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
    const again = fetchMock.mock.calls.slice(before).map(([url]) => String(url).split("?")[0]);
    // A fresh totals answer is also what lets the invoice list be asked for.
    expect(again.filter((url) => url !== "/api/invoices")).toEqual([path]);
  });

  it.each([
    [CALENDAR, "today-visit"],
    [INBOX, "today-gaps"],
    [COUNTS, "today-counts"],
  ])("gives up on %s after ten seconds", async (path, id) => {
    vi.useFakeTimers();
    responses[path] = () => new Promise(() => {});
    render(<DashboardPage />);
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    expect(screen.getByTestId(id)).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
    expect(within(screen.getByTestId(id)).getByRole("alert")).toHaveTextContent("Could not check");
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument();
  });

  it("says how many jobs it checked when it did not check them all", async () => {
    responses[INBOX] = inbox([], 50, 63);
    render(<DashboardPage />);
    expect(await screen.findByText("Checked 50 of 63 jobs.")).toBeInTheDocument();
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument();
  });

  it("an inbox reply that does not say what it checked is a failed read", async () => {
    responses[INBOX] = () => json({ data: [] });
    render(<DashboardPage />);
    expect(await within(today()).findByRole("alert")).toHaveTextContent("Could not check jobs");
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument();
  });
});

describe("a page left open", () => {
  const show = () => act(async () => void document.dispatchEvent(new Event("visibilitychange")));

  it("reads everything again when it is looked at later, so an old all clear never stays", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 19, 9, 0) });
    render(<DashboardPage />);
    await within(today()).findByText(EMPTY);

    vi.setSystemTime(new Date(2026, 11, 19, 9, 2));
    await show();
    expect(asked(INBOX)).toHaveLength(1);

    responses[INBOX] = inbox([aGap], 1, 1);
    vi.setSystemTime(new Date(2026, 11, 19, 10, 0));
    await show();
    await within(today()).findByRole("link", { name: /27 Jacaranda Avenue/ });
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument();
    expect([CALENDAR, INBOX, COUNTS].map((path) => asked(path).length)).toEqual([2, 2, 2]);
  });

  it("reads everything again when the day turns over", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date(2026, 11, 19, 23, 58) });
    render(<DashboardPage />);
    await within(today()).findByText(EMPTY);
    await act(() => vi.advanceTimersByTimeAsync(180_000));
    expect([CALENDAR, INBOX, COUNTS].map((path) => asked(path).length)).toEqual([2, 2, 2]);
  });
});

describe("who sees what", () => {
  const MONEY = /\$\s?\d|invoice|payment|money|\bbill\b|unpaid/i;

  function asStaff() {
    signIn("USER");
    responses["/api/invoices"] = () => failure(403);
    responses[INBOX] = () => failure(403);
    responses["/api/addons/catalog"] = () =>
      json({
        addons: [{ sku: "VOICE", name: "Voice", description: "Voice benefit.", amount: 11, currency: "AUD", interval: "month", perSeat: false }],
        owned: [],
        access: { VOICE: { label: "optional_paid", holding: "none", action: "ask_owner", reason: "Ask your business owner." } },
      });
  }

  it("staff: never asks for the inbox or the invoices, and shows no money", async () => {
    asStaff();
    responses[COUNTS] = counts({ activeJobs: 2, awaitingPayment: null, mayViewMoney: false });
    const { container } = render(<DashboardPage />);
    expect(await within(today()).findByText("2 inspections not closed.")).toBeInTheDocument();
    expect(await screen.findByTestId("addon-card-VOICE")).toHaveTextContent("Ask your business owner.");
    expect(container).not.toHaveTextContent(MONEY);
    expect(asked(INBOX)).toEqual([]);
    expect(asked("/api/invoices")).toEqual([]);
  });

  it("staff: a failed totals read shows no money either", async () => {
    asStaff();
    responses[COUNTS] = () => failure();
    const { container } = render(<DashboardPage />);
    expect(await within(today()).findByRole("alert")).toHaveTextContent("Could not check open jobs");
    await screen.findByTestId("addon-card-VOICE");
    expect(container).not.toHaveTextContent(MONEY);
    expect(asked("/api/invoices")).toEqual([]);
  });

  it("the money check above can see money: the owner's page has it", async () => {
    responses[COUNTS] = counts({ awaitingPayment: 1 });
    const { container } = render(<DashboardPage />);
    await within(today()).findByText("1 invoice not paid.");
    expect(container).toHaveTextContent(MONEY);
  });

  it("a refused inbox is not a failure for someone since made staff", async () => {
    signIn("MANAGER");
    responses[INBOX] = () => failure(403);
    render(<DashboardPage />);
    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("a manager in Simple mode stays on the home page", async () => {
    signIn("MANAGER");
    render(<DashboardPage />);
    await screen.findByText(EMPTY);
    await act(async () => {});
    expect(auth.replace).not.toHaveBeenCalled();
  });
});

describe("plain words", () => {
  it("never shows a stored status code", async () => {
    const at = "2026-10-01T00:00:00Z";
    responses["/api/inspections"] = () =>
      json({ inspections: [{ id: "i", inspectionNumber: "N-9", propertyAddress: "9 Harbour Road", status: "IN_BILLING", createdAt: at }] });
    responses["/api/reports"] = () =>
      json({ reports: [{ id: "r", title: "Water damage", clientName: "Jordan", status: "PENDING", createdAt: at }] });
    responses["/api/invoices"] = () => json({ invoices: [{ id: "n", invoiceNumber: "77", status: "PARTIALLY_PAID" }] });
    const { container } = render(<DashboardPage />);
    expect(await screen.findByText("In billing")).toBeInTheDocument();
    expect(await screen.findByText("Partially Paid")).toBeInTheDocument();
    expect(screen.getAllByText("Pending").length).toBeGreaterThan(0);
    expect(container.textContent).not.toMatch(/IN_BILLING|PARTIALLY_PAID|PENDING/);
  });

  it.each([
    ["Robin Example", "Good to see you, Robin"],
    [null, "Good to see you"],
  ])("greets %s by name or not at all, never as 'there'", async (name, greeting) => {
    signIn("ADMIN", name);
    render(<DashboardPage />);
    await screen.findByText(EMPTY);
    expect(today()).toHaveTextContent(new RegExp(`^${greeting} · Example Restoration`));
    expect(today()).not.toHaveTextContent(/\bthere\b/);
  });
});

describe("Simple workspace panel", () => {
  const page = (
    <SimpleWorkspaceContext.Provider value={{ switchToAdvanced: vi.fn(), switching: false }}>
      <DashboardPage />
    </SimpleWorkspaceContext.Provider>
  );

  it("stays dismissed on this device, and shows nothing in Advanced", async () => {
    const first = render(page);
    const panel = await screen.findByRole("region", { name: "Simple workspace" });
    // No second copy of the menu.
    expect(within(panel).queryAllByRole("link")).toEqual([]);
    fireEvent.click(within(panel).getByRole("button", { name: "Dismiss" }));
    first.unmount();
    window.sessionStorage.clear(); // a new visit on the same device
    const second = render(page);
    await screen.findByText(EMPTY);
    expect(screen.queryByRole("region", { name: "Simple workspace" })).not.toBeInTheDocument();
    second.unmount();

    window.localStorage.clear();
    render(<DashboardPage />);
    await screen.findByText(EMPTY);
    expect(screen.queryByRole("region", { name: "Simple workspace" })).not.toBeInTheDocument();
  });
});
