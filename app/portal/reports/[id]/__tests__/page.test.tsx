// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { Suspense } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// RA-8455: a restorer's approval request is saved as a PENDING ReportApproval
// row. The homeowner must be able to answer it from /portal/reports/[id];
// before this fix the page showed a "PENDING" badge and no control.

const portalFetch = vi.fn();
const signedIn = { clientId: "c_1" };
vi.mock("@/lib/portal/client-session", () => ({
  getStoredClientSession: () => signedIn,
  portalFetch: (...a: unknown[]) => portalFetch(...a),
}));
// A stable router: the page's effect depends on it, so a new object per
// render would refetch forever.
const router = { push: vi.fn() };
vi.mock("next/navigation", () => ({
  useRouter: () => router,
}));
vi.mock("react-hot-toast", () => ({
  default: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("@/components/portal/ClientPortalAccountLayout", () => ({
  ClientPortalAccountLayout: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

import PortalReportDetail from "../page";

type Approval = {
  id: string;
  approvalType: "SCOPE_OF_WORK" | "COST_ESTIMATE";
  status: string;
  requestedAt: string;
  respondedAt: string | null;
  clientComments: string | null;
  price?: { totalCents: number; totalText: string } | null;
  work?: string[] | null;
  open: boolean;
};

function report(approvals: Approval[]) {
  return {
    id: "r_1",
    title: "Kitchen water damage",
    description: null,
    status: "PENDING",
    propertyAddress: "1 Test Street",
    hazardType: "WATER",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    completionDate: null,
    costEstimationDocument: null,
    client: { name: "Home Owner", email: "h@example.com", phone: null },
    user: {
      name: null,
      businessName: "Test Restorations",
      businessPhone: null,
      businessEmail: null,
    },
    approvals,
  };
}

const pendingCost: Approval = {
  id: "ap_req",
  approvalType: "COST_ESTIMATE",
  status: "PENDING",
  requestedAt: "2026-11-02T00:00:00.000Z",
  respondedAt: null,
  clientComments: null,
  price: { totalCents: 267714, totalText: "$2,677.14" },
  open: true,
};
const answeredCost: Approval = {
  id: "ap_old",
  approvalType: "COST_ESTIMATE",
  status: "CHANGES_REQUESTED",
  requestedAt: "2026-11-01T00:00:00.000Z",
  respondedAt: "2026-11-01T01:00:00.000Z",
  clientComments: "Please split the drying line",
  open: false,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function renderWith(approvals: Approval[]) {
  portalFetch.mockImplementation(async () =>
    jsonResponse({ report: report(approvals) }),
  );
  await act(async () => {
    render(
      <Suspense fallback={null}>
        <PortalReportDetail params={Promise.resolve({ id: "r_1" })} />
      </Suspense>,
    );
  });
  await screen.findByText("Kitchen water damage");
  // The approval card is the heading's grandparent (card > header row > h3).
  const card = screen.getByRole("heading", { name: "Cost Estimate" })
    .parentElement?.parentElement;
  expect(card).toBeTruthy();
  return card as HTMLElement;
}

/** Opens the request, picks an answer and sends it. */
async function answerWith(card: HTMLElement, status: string, note = "") {
  fireEvent.click(within(card).getByRole("button", { name: /review & approve/i }));
  fireEvent.change(await screen.findByLabelText("Your Decision"), {
    target: { value: status },
  });
  if (note) {
    fireEvent.change(screen.getByLabelText(/comments/i), { target: { value: note } });
  }
  await send();
}
const send = () =>
  act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /^submit$/i }));
  });
const posts = () =>
  portalFetch.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => init);

/** The answers to come: GETs from `loads`, POSTs from `sends`. */
function serve(loads: () => Promise<Response>, sends: () => Promise<Response>) {
  portalFetch.mockImplementation((_url: string, init?: RequestInit) =>
    init?.method === "POST" ? sends() : loads(),
  );
}

beforeEach(() => {
  portalFetch.mockReset();
  router.push.mockReset();
  sessionStorage.clear();
  signedIn.clientId = "c_1";
});

describe("/portal/reports/[id] approvals", () => {
  it("gives the homeowner a control to answer a pending cost request", async () => {
    const card = await renderWith([pendingCost]);
    expect(
      within(card).getByRole("button", { name: /review & approve/i }),
    ).toBeInTheDocument();
    expect(within(card).getByText(/your restorer has asked/i)).toBeInTheDocument();
  });

  it("sends the answer for the request on screen, and no price", async () => {
    const card = await renderWith([pendingCost]);
    await answerWith(card, "APPROVED", "Go ahead");
    expect(posts()).toHaveLength(1);
    expect(JSON.parse(posts()[0].body)).toEqual({
      approvalType: "COST_ESTIMATE",
      approvalId: "ap_req",
      status: "APPROVED",
      clientComments: "Go ahead",
    });
  });

  it("sends nothing until the client has chosen an answer", async () => {
    const card = await renderWith([pendingCost]);
    fireEvent.click(within(card).getByRole("button", { name: /review & approve/i }));
    expect(await screen.findByRole("button", { name: /^submit$/i })).toBeDisabled();
  });

  it("carries nothing over from one request to the next", async () => {
    const card = await renderWith([pendingCost]);
    fireEvent.click(within(card).getByRole("button", { name: /review & approve/i }));
    fireEvent.change(await screen.findByLabelText("Your Decision"), {
      target: { value: "REJECTED" },
    });
    fireEvent.change(screen.getByLabelText(/comments/i), { target: { value: "No" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(within(card).getByRole("button", { name: /review & approve/i }));
    expect(await screen.findByLabelText("Your Decision")).toHaveValue("");
    expect(screen.getByLabelText(/comments/i)).toHaveValue("");
  });

  it("shows the answer at once, even when the refresh fails", async () => {
    const card = await renderWith([pendingCost]);
    serve(
      async () => jsonResponse({}, 500),
      async () => jsonResponse({ approval: {} }, 201),
    );
    await answerWith(card, "APPROVED");
    expect(await within(card).findByText("APPROVED")).toBeInTheDocument();
    expect(within(card).queryByRole("button")).toBeNull();
  });

  it("sends a retry under the same key, and a changed answer under a new one", async () => {
    const card = await renderWith([pendingCost]);
    serve(
      async () => jsonResponse({ report: report([pendingCost]) }),
      async () => {
        throw new Error("offline");
      },
    );
    await answerWith(card, "APPROVED");
    await send();
    fireEvent.change(screen.getByLabelText("Your Decision"), {
      target: { value: "REJECTED" },
    });
    await send();
    const [first, second, third] = posts().map((p) => p.headers["Idempotency-Key"]);
    expect(second).toBe(first);
    expect(third).not.toBe(first);
  });

  it("asks the client to sign in again when their session has ended", async () => {
    const card = await renderWith([pendingCost]);
    serve(
      async () => jsonResponse({ report: report([pendingCost]) }),
      async () => jsonResponse({}, 401),
    );
    await answerWith(card, "APPROVED");
    expect(router.push).toHaveBeenCalledWith("/portal/login");
  });

  const reviewIn = (card: HTMLElement) =>
    fireEvent.click(within(card).getByRole("button", { name: /review & approve/i }));

  it.each([
    ["the session has ended", 401],
    ["the request has changed", 409],
  ])("keeps the note, never the decision, when %s", async (_why, status) => {
    const card = await renderWith([pendingCost]);
    serve(
      async () => jsonResponse({ report: report([{ ...pendingCost, id: "ap_new" }]) }),
      async () => jsonResponse({ error: { message: "No" } }, status),
    );
    await answerWith(card, "REJECTED", "Please keep the cabinets");
    if (status === 401) {
      // Signed in again, on a fresh page.
      cleanup();
      reviewIn(await renderWith([pendingCost]));
    } else {
      reviewIn(card);
    }
    expect(await screen.findByLabelText(/comments/i)).toHaveValue("Please keep the cabinets");
    expect(screen.getByLabelText("Your Decision")).toHaveValue("");
  });

  it("keeps the note when the browser's storage is full", async () => {
    const card = await renderWith([pendingCost]);
    serve(
      async () => jsonResponse({ report: report([{ ...pendingCost, id: "ap_new" }]) }),
      async () => jsonResponse({ error: { message: "No" } }, 409),
    );
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    await answerWith(card, "REJECTED", "Please keep the cabinets");
    full.mockRestore();
    reviewIn(card);
    expect(await screen.findByLabelText(/comments/i)).toHaveValue("Please keep the cabinets");
  });

  it("never shows one client's note to the next client in this browser", async () => {
    const card = await renderWith([pendingCost]);
    serve(
      async () => jsonResponse({ report: report([pendingCost]) }),
      async () => jsonResponse({ error: { message: "No" } }, 401),
    );
    await answerWith(card, "REJECTED", "Please keep the cabinets");
    cleanup();
    signedIn.clientId = "c_2";
    reviewIn(await renderWith([pendingCost]));
    expect(await screen.findByLabelText(/comments/i)).toHaveValue("");
  });

  it("leaves the form alone while the first try is still being saved", async () => {
    const card = await renderWith([pendingCost]);
    serve(
      async () => jsonResponse({ report: report([pendingCost]) }),
      async () => new Response("{}", { status: 409, headers: { "Retry-After": "2" } }),
    );
    await answerWith(card, "REJECTED", "Too dear");
    expect(screen.getByLabelText(/comments/i)).toHaveValue("Too dear");
    await send();
    const [first, second] = posts().map((p) => p.headers["Idempotency-Key"]);
    expect(second).toBe(first);
  });

  it("doesn't show a replayed yes beside a price it may no longer belong to", async () => {
    const card = await renderWith([pendingCost]);
    serve(
      async () => jsonResponse({}, 500),
      async () =>
        new Response("{}", { status: 201, headers: { "Idempotent-Replayed": "true" } }),
    );
    await answerWith(card, "APPROVED");
    expect(within(card).queryByText("APPROVED")).toBeNull();
    expect(within(card).getByRole("button", { name: /review & approve/i })).toBeDisabled();
  });

  it("shows the total beside the button and again before the client submits", async () => {
    const card = await renderWith([pendingCost]);
    expect(within(card).getByText("Total including GST")).toBeInTheDocument();
    expect(within(card).getByText("$2,677.14")).toBeInTheDocument();
    fireEvent.click(within(card).getByRole("button", { name: /review & approve/i }));
    expect(
      within(await screen.findByRole("dialog")).getByText("$2,677.14"),
    ).toBeInTheDocument();
  });

  it("can't be approved when the request has no price", async () => {
    const card = await renderWith([{ ...pendingCost, price: null }]);
    expect(within(card).getByText(/no price is shown here yet/i)).toBeInTheDocument();
    fireEvent.click(within(card).getByRole("button", { name: /review & approve/i }));
    await screen.findByLabelText("Your Decision");
    expect(screen.queryByRole("option", { name: "Approve" })).toBeNull();
    expect(screen.getByRole("option", { name: "Reject" })).toBeInTheDocument();
  });

  const pendingScope: Approval = {
    ...pendingCost,
    id: "ap_scope",
    approvalType: "SCOPE_OF_WORK",
    price: null,
    work: ["Lead technician: 12 hours", "Air Mover: 6 for 3 days"],
  };

  it("shows the work beside the button and again before the client approves it", async () => {
    await renderWith([pendingScope]);
    expect(screen.getByText("Air Mover: 6 for 3 days")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /review & approve/i }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText("Lead technician: 12 hours")).toBeInTheDocument();
    expect(dialog.getByRole("option", { name: "Approve" })).toBeInTheDocument();
  });

  it("can't approve work that isn't on the page", async () => {
    await renderWith([{ ...pendingScope, work: null }]);
    fireEvent.click(screen.getByRole("button", { name: /review & approve/i }));
    await screen.findByLabelText("Your Decision");
    expect(screen.queryByRole("option", { name: "Approve" })).toBeNull();
  });

  it("shows the new price when the one on screen is out of date", async () => {
    const card = await renderWith([pendingCost]);
    const next = {
      ...pendingCost,
      id: "ap_new",
      price: { totalCents: 900000, totalText: "$9,000.00" },
    };
    serve(
      async () => jsonResponse({ report: report([next]) }),
      async () => jsonResponse({ error: { message: "This request has changed" } }, 409),
    );
    await answerWith(card, "APPROVED");
    expect(await screen.findByText("$9,000.00")).toBeInTheDocument();
    expect(screen.queryByText("$2,677.14")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("lets nothing be answered from an out of date page until it reloads", async () => {
    const card = await renderWith([pendingCost]);
    let up = false;
    serve(
      async () => (up ? jsonResponse({ report: report([pendingCost]) }) : jsonResponse({}, 500)),
      async () => jsonResponse({}, 409),
    );
    await answerWith(card, "APPROVED");
    const review = () => within(card).getByRole("button", { name: /review & approve/i });
    expect(review()).toBeDisabled();
    up = true;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    });
    expect(review()).toBeEnabled();
  });

  it.each<[string, Approval[], RegExp]>([
    ["nothing has been asked", [], /has not asked for your decision yet/i],
    ["the quote is being changed", [{ ...pendingCost, open: false }], /is updating this/i],
  ])("offers no control when %s", async (_name, approvals, words) => {
    const card = await renderWith(approvals);
    expect(within(card).getByText(words)).toBeInTheDocument();
    expect(within(card).queryByRole("button")).toBeNull();
  });

  it("shows an answered approval as a badge with no control", async () => {
    const card = await renderWith([answeredCost]);
    expect(within(card).getByText("CHANGES REQUESTED")).toBeInTheDocument();
    expect(within(card).queryByRole("button")).toBeNull();
  });
});
