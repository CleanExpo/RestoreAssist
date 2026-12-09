// @vitest-environment jsdom
/**
 * RA-8011 Slice C: the pipeline board as a person uses it.
 *
 * A fake lead API sits behind global fetch. It pages each column the way
 * GET /api/leads does, and answers PATCH by the real compare-and-set rule
 * (If-Match must equal the server's own leadEtag of the stored lead), plus
 * the real stage rules: Won needs a job, Lost needs a reason, Won is final.
 * Any request can be held or failed, so the tests can line up the races the
 * board has to survive.
 */
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const reported = vi.hoisted(() => vi.fn());
vi.mock("@/lib/observability", () => ({ reportClientError: reported }));

import { LeadBoard } from "../LeadBoard";
import type { BoardLead } from "@/lib/leads/board-client";
import { leadEtag } from "@/lib/leads/lead-dto";
import type { LeadOrphanReport } from "@/lib/leads/lead-orphans";

const T0 = "2026-12-07T01:00:00.000Z";

function lead(id: string, fields: Partial<BoardLead> = {}): BoardLead {
  return {
    id,
    clientId: "c-a",
    stage: "NEW",
    source: "PHONE",
    summary: `Lead ${id}`,
    inspectionId: null,
    stageChangedAt: T0,
    createdAt: T0,
    updatedAt: T0,
    ...fields,
  };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const refusal = (status: number, code: string, message: string) =>
  json(status, { error: { code, message, eventId: "evt-1" } });

const CLEAR: LeadOrphanReport = {
  kinds: {
    CLIENT_ARCHIVED: { items: [], count: 0, truncated: false },
    CLIENT_OWNER_LEFT: { items: [], count: 0, truncated: false },
    WON_JOB_GONE: { items: [], count: 0, truncated: false },
    WON_JOB_DETACHED: { items: [], count: 0, truncated: false },
    JOB_WITHOUT_LEAD: { items: [], count: 0, truncated: false },
  },
};

type Gate = { promise: Promise<void>; release: () => void };
function gate(): Gate {
  let release!: () => void;
  const promise = new Promise<void>((r) => (release = r));
  return { promise, release };
}

/** The lead API, in memory. */
function fakeApi(initial: BoardLead[]) {
  const leads = new Map(initial.map((l) => [l.id, { ...l }]));
  let clock = Date.parse(T0);
  const patches: { id: string; body: Record<string, unknown> }[] = [];
  /** Hold the next list read of a stage until released (the reply is the state at call time). */
  const holdList = new Map<string, Gate>();
  const failList = new Set<string>();
  let holdPatch: Gate | null = null;
  let failPatch = false;
  let jobs: Response | (() => Response) = json(200, { jobs: [] });
  let orphans: () => Response = () => json(200, { report: CLEAR });
  let history: () => Response | Promise<Response> = () => json(200, { history: [] });

  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const path = url.pathname;
    if (path === "/api/leads") {
      const stage = url.searchParams.get("stage") ?? "";
      expect(url.searchParams.get("scope")).toBe("own");
      const page = Number(url.searchParams.get("page"));
      const limit = Number(url.searchParams.get("limit"));
      const all = [...leads.values()].filter((l) => l.stage === stage);
      const reply = json(200, {
        leads: all.slice((page - 1) * limit, page * limit),
        pagination: { total: all.length, page, limit },
      });
      const held = holdList.get(stage);
      if (held) {
        holdList.delete(stage);
        await held.promise; // ignores the abort signal on purpose: a late reply must still be ignored
      }
      if (failList.has(stage)) return refusal(500, "INTERNAL", "Something went wrong");
      return reply;
    }
    if (path === "/api/leads/orphans") return orphans();
    const [, id, sub] = path.match(/^\/api\/leads\/([^/]+)(?:\/(\w+))?$/) ?? [];
    if (sub === "jobs") return typeof jobs === "function" ? jobs() : jobs.clone();
    if (sub === "history") return history();
    const current = leads.get(decodeURIComponent(id ?? ""));
    if (!current) return refusal(404, "NOT_FOUND", "Lead not found");
    if (init?.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      patches.push({ id: current.id, body });
      if (holdPatch) await holdPatch.promise;
      if (failPatch) return json(500, { error: { code: "INTERNAL", message: "Something went wrong", eventId: "evt-500" } });
      if (new Headers(init.headers).get("if-match") !== leadEtag(new Date(current.updatedAt))) {
        return refusal(409, "CONFLICT", "This lead changed since you opened it. Reload and try again.");
      }
      if (current.stage === "WON") return refusal(409, "LEAD_WON_FINAL", "Won leads cannot be moved.");
      if (body.stage === "WON" && !body.inspectionId) return refusal(400, "VALIDATION", "Choose a job.");
      if (body.stage === "WON" && [...leads.values()].some((l) => l.id !== current.id && l.inspectionId === body.inspectionId)) {
        return refusal(409, "INSPECTION_ALREADY_WON", "That job is already linked to another lead.");
      }
      if (body.stage === "LOST" && !body.lostReason) return refusal(400, "VALIDATION", "Give a reason.");
      clock += 1000;
      const at = new Date(clock).toISOString();
      const next: BoardLead = {
        ...current,
        stage: body.stage as BoardLead["stage"],
        inspectionId: (body.inspectionId as string | undefined) ?? current.inspectionId,
        stageChangedAt: at,
        updatedAt: at,
      };
      leads.set(current.id, next);
      return json(200, { lead: next });
    }
    return json(200, { lead: current });
  });

  return {
    fetcher,
    leads,
    patches,
    holdList,
    failList,
    holdPatches: () => (holdPatch = gate()),
    releasePatches: () => holdPatch?.release(),
    failPatches: () => (failPatch = true),
    setJobs: (r: Response | (() => Response)) => (jobs = r),
    setOrphans: (r: () => Response) => (orphans = r),
    setHistory: (r: () => Response | Promise<Response>) => (history = r),
    /** Someone else edits a lead behind the board's back. */
    touch(id: string) {
      clock += 1000;
      const l = leads.get(id)!;
      leads.set(id, { ...l, summary: `${l.summary} (edited)`, updatedAt: new Date(clock).toISOString() });
    },
  };
}

let api: ReturnType<typeof fakeApi>;

function setup(initial: BoardLead[]) {
  api = fakeApi(initial);
  vi.stubGlobal("fetch", api.fetcher);
  render(<LeadBoard />);
}

const column = (label: string) => screen.getByRole("region", { name: new RegExp(`^${label}\\b`) });
const card = (summary: string) => screen.getByText(summary).closest("article") as HTMLElement;

async function chooseStage(summary: string, value: string) {
  fireEvent.change(within(card(summary)).getByLabelText("Move to"), { target: { value } });
}

async function move(summary: string) {
  fireEvent.click(within(card(summary)).getByRole("button", { name: /^Move$/ }));
}

beforeEach(() => {
  reported.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("LeadBoard loading", () => {
  it("shows a failed column as an error with Retry, never as an empty stage", async () => {
    const leads = [lead("1")];
    api = fakeApi(leads);
    api.failList.add("NEW");
    vi.stubGlobal("fetch", api.fetcher);
    render(<LeadBoard />);

    const newColumn = column("New");
    expect(await within(newColumn).findByRole("alert")).toHaveTextContent("Could not load this list");
    expect(within(newColumn).queryByText("No leads at this stage.")).toBeNull();

    api.failList.delete("NEW");
    fireEvent.click(within(newColumn).getByRole("button", { name: /Retry/ }));
    expect(await within(column("New")).findByText("Lead 1")).toBeInTheDocument();
  });

  it("shows an empty column as empty only after it loaded", async () => {
    setup([lead("1")]);
    expect(await within(column("Contacted")).findByText("No leads at this stage.")).toBeInTheDocument();
  });
});

describe("LeadBoard moves", () => {
  it("moves a lead with If-Match and shows it in its new column", async () => {
    setup([lead("1")]);
    await screen.findByText("Lead 1");
    await chooseStage("Lead 1", "CONTACTED");
    await move("Lead 1");

    expect(await within(column("Contacted")).findByText("Lead 1")).toBeInTheDocument();
    await waitFor(() => expect(within(column("New")).queryByText("Lead 1")).toBeNull());
    expect(api.patches).toEqual([{ id: "1", body: { stage: "CONTACTED" } }]);
    expect(screen.getByRole("status")).toHaveTextContent("Moved to Contacted.");
  });

  it("refuses a stale move, leaves the card where it was, and reloads on request", async () => {
    setup([lead("1")]);
    await screen.findByText("Lead 1");
    api.touch("1");
    await chooseStage("Lead 1", "CONTACTED");
    await move("Lead 1");

    expect(await within(card("Lead 1")).findByRole("alert")).toHaveTextContent("changed since you opened it");
    expect(within(column("New")).getByText("Lead 1")).toBeInTheDocument();

    fireEvent.click(within(card("Lead 1")).getByRole("button", { name: /Reload the board/ }));
    expect(await within(column("New")).findByText("Lead 1 (edited)")).toBeInTheDocument();

    // The reloaded card carries the new ETag, so the same move now goes through.
    await chooseStage("Lead 1 (edited)", "CONTACTED");
    await move("Lead 1 (edited)");
    expect(await within(column("Contacted")).findByText("Lead 1 (edited)")).toBeInTheDocument();
  });

  it("will not send a Won move until a job is chosen, then sends that job", async () => {
    setup([lead("1")]);
    api.setJobs(json(200, { jobs: [{ id: "job-9", inspectionNumber: "INS-9", propertyAddress: "1 Main St", createdAt: T0 }] }));
    await screen.findByText("Lead 1");
    await chooseStage("Lead 1", "WON");

    const moveButton = within(card("Lead 1")).getByRole("button", { name: /^Move$/ });
    expect(moveButton).toBeDisabled();
    fireEvent.change(await within(card("Lead 1")).findByLabelText("Job this lead became"), {
      target: { value: "job-9" },
    });
    expect(moveButton).toBeEnabled();
    await move("Lead 1");

    expect(await within(column("Won")).findByText("Lead 1")).toBeInTheDocument();
    expect(api.patches).toEqual([{ id: "1", body: { stage: "WON", inspectionId: "job-9" } }]);
  });

  it("will not send a Lost move without a reason, and Other needs typed text", async () => {
    setup([lead("1")]);
    await screen.findByText("Lead 1");
    await chooseStage("Lead 1", "LOST");
    const moveButton = within(card("Lead 1")).getByRole("button", { name: /^Move$/ });
    expect(moveButton).toBeDisabled();

    const reason = within(card("Lead 1")).getByLabelText("Why was it lost?");
    fireEvent.change(reason, { target: { value: (reason as HTMLSelectElement).options[reason.childElementCount - 1].value } });
    expect(within(card("Lead 1")).getByText("Do not record health or personal details.")).toBeInTheDocument();
    expect(moveButton).toBeDisabled();
    fireEvent.change(within(card("Lead 1")).getByLabelText("Reason"), { target: { value: "   " } });
    expect(moveButton).toBeDisabled();

    fireEvent.change(reason, { target: { value: "Price" } });
    expect(moveButton).toBeEnabled();
    await move("Lead 1");
    expect(await within(column("Lost")).findByText("Lead 1")).toBeInTheDocument();
    expect(api.patches).toEqual([{ id: "1", body: { stage: "LOST", lostReason: "Price" } }]);
  });

  it("shows the error reference when a move fails on the server and did not land", async () => {
    setup([lead("1")]);
    await screen.findByText("Lead 1");
    api.failPatches();
    await chooseStage("Lead 1", "CONTACTED");
    await move("Lead 1");

    const alert = await within(card("Lead 1")).findByRole("alert");
    expect(alert).toHaveTextContent("We could not confirm the move. Reload the board. Error ID evt-500.");
    expect(within(column("New")).getByText("Lead 1")).toBeInTheDocument();
    expect(within(card("Lead 1")).getByRole("button", { name: /Reload the board/ })).toBeInTheDocument();
  });

  it("clears a card's failed-move message once the board is reloaded, even when the lead did not change", async () => {
    setup([lead("1")]);
    await screen.findByText("Lead 1");
    api.failPatches();
    await chooseStage("Lead 1", "CONTACTED");
    await move("Lead 1");
    await within(card("Lead 1")).findByRole("alert");

    fireEvent.click(within(card("Lead 1")).getByRole("button", { name: /Reload the board/ }));
    await waitFor(() => expect(within(card("Lead 1")).queryByText(/could not confirm/)).not.toBeInTheDocument());
    expect(within(column("New")).getByText("Lead 1")).toBeInTheDocument();
  });

  it("closes an open history on Reload, so it is never shown out of date", async () => {
    setup([lead("1")]);
    await screen.findByText("Lead 1");
    fireEvent.click(within(card("Lead 1")).getByRole("button", { name: /Show history/ }));
    await within(card("Lead 1")).findByRole("button", { name: /Hide history/ });

    fireEvent.click(screen.getByRole("button", { name: /^Reload$/ }));
    expect(await within(card("Lead 1")).findByRole("button", { name: /Show history/ })).toBeInTheDocument();
  });

  const OLD_ROW = { fromStage: "NEW", toStage: "CONTACTED", changedAt: T0, changedBy: { id: "u-old", name: "Old" }, viaPlatformOperator: false };

  it("a history answer that arrives after Reload does not reopen the panel", async () => {
    setup([lead("1")]);
    await screen.findByText("Lead 1");
    const late = gate();
    api.setHistory(() => late.promise.then(() => json(200, { history: [OLD_ROW] })));
    fireEvent.click(within(card("Lead 1")).getByRole("button", { name: /Show history/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Reload$/ }));
    await within(card("Lead 1")).findByRole("button", { name: /Show history/ });

    await act(async () => late.release());
    expect(within(card("Lead 1")).getByRole("button", { name: /Show history/ })).toBeInTheDocument();
    expect(within(card("Lead 1")).queryByText(/by Old/)).toBeNull();
  });

  it("a history answer that arrives after the person closed the panel does not reopen it", async () => {
    setup([lead("1")]);
    await screen.findByText("Lead 1");
    const late = gate();
    api.setHistory(() => late.promise.then(() => json(200, { history: [OLD_ROW] })));
    fireEvent.click(within(card("Lead 1")).getByRole("button", { name: /Show history/ }));
    fireEvent.click(within(card("Lead 1")).getByRole("button", { name: /Hide history/ }));

    await act(async () => late.release());
    expect(within(card("Lead 1")).getByRole("button", { name: /Show history/ })).toBeInTheDocument();
    expect(within(card("Lead 1")).queryByText(/by Old/)).toBeNull();
  });

  it("a job list that arrives after Reload is not the one offered next", async () => {
    setup([lead("1")]);
    await screen.findByText("Lead 1");
    const late = gate();
    const oldJob = { id: "job-old", inspectionNumber: "INS-OLD", propertyAddress: "Old St", createdAt: T0 };
    const newJob = { id: "job-new", inspectionNumber: "INS-NEW", propertyAddress: "New St", createdAt: T0 };
    api.setJobs(() => late.promise.then(() => json(200, { jobs: [oldJob] })) as unknown as Response);
    await chooseStage("Lead 1", "WON");
    fireEvent.click(screen.getByRole("button", { name: /^Reload$/ }));
    await waitFor(() => expect(within(card("Lead 1")).queryByLabelText("Job this lead became")).toBeNull());

    await act(async () => late.release());
    api.setJobs(json(200, { jobs: [newJob] }));
    await chooseStage("Lead 1", "WON");
    const picker = await within(card("Lead 1")).findByLabelText("Job this lead became");
    await within(picker).findByText(/INS-NEW/);
    expect(within(picker).queryByText(/INS-OLD/)).toBeNull();
  });

  it("still shows the outcome of the person's own move when a Reload happened while it was in flight", async () => {
    setup([lead("1")]);
    await screen.findByText("Lead 1");
    api.holdPatches();
    api.failPatches();
    await chooseStage("Lead 1", "CONTACTED");
    fireEvent.click(within(card("Lead 1")).getByRole("button", { name: /^Move$/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Reload$/ }));
    await act(async () => api.releasePatches());

    const alert = await within(card("Lead 1")).findByRole("alert");
    expect(alert).toHaveTextContent("We could not confirm the move. Reload the board. Error ID evt-500.");
  });

  it("a job another card has just won is refused by the server and the lead stays put", async () => {
    setup([lead("1"), lead("2", { stage: "WON", inspectionId: "job-9" })]);
    api.setJobs(json(200, { jobs: [{ id: "job-9", inspectionNumber: "INS-9", propertyAddress: "1 Main St", createdAt: T0 }] }));
    await screen.findByText("Lead 1");
    await chooseStage("Lead 1", "WON");
    fireEvent.change(await within(card("Lead 1")).findByLabelText("Job this lead became"), { target: { value: "job-9" } });
    await move("Lead 1");

    expect(await within(card("Lead 1")).findByRole("alert")).toHaveTextContent("That job is already linked to another lead.");
    expect(within(column("New")).getByText("Lead 1")).toBeInTheDocument();
  });

  it("offers no move out of Won", async () => {
    setup([lead("1", { stage: "WON", inspectionId: "job-1" })]);
    await within(column("Won")).findByText("Lead 1");
    expect(within(card("Lead 1")).getByText("Won leads stay won.")).toBeInTheDocument();
    expect(within(card("Lead 1")).queryByLabelText("Move to")).toBeNull();
  });

  it("sends one PATCH for a double click", async () => {
    setup([lead("1")]);
    await screen.findByText("Lead 1");
    await chooseStage("Lead 1", "CONTACTED");
    api.holdPatches();
    const button = within(card("Lead 1")).getByRole("button", { name: /^Move$/ });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(api.patches).toHaveLength(1));
    await act(async () => api.releasePatches());
    expect(await within(column("Contacted")).findByText("Lead 1")).toBeInTheDocument();
    expect(api.patches).toHaveLength(1);
  });

  it("does not let a column load that started before a move overwrite it", async () => {
    api = fakeApi([lead("1")]);
    const held = gate();
    api.holdList.set("CONTACTED", held); // first Contacted load answers "empty", late
    vi.stubGlobal("fetch", api.fetcher);
    render(<LeadBoard />);

    await within(column("New")).findByText("Lead 1");
    await chooseStage("Lead 1", "CONTACTED");
    await move("Lead 1");
    expect(await within(column("Contacted")).findByText("Lead 1")).toBeInTheDocument();

    await act(async () => held.release());
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(within(column("Contacted")).getByText("Lead 1")).toBeInTheDocument();
    expect(within(column("Contacted")).queryByText("No leads at this stage.")).toBeNull();
  });

  it("after 3 of 60 leads move out, Load more shows the other 57 once each", async () => {
    const sixty = Array.from({ length: 60 }, (_, i) => lead(String(i + 1).padStart(2, "0")));
    setup(sixty);
    await within(column("New")).findByText("Showing 50 of 60");

    for (const id of ["01", "02", "03"]) {
      await chooseStage(`Lead ${id}`, "CONTACTED");
      await move(`Lead ${id}`);
      await within(column("Contacted")).findByText(`Lead ${id}`);
    }
    await within(column("New")).findByText("Showing 50 of 57");

    fireEvent.click(within(column("New")).getByRole("button", { name: "Load more" }));
    await within(column("New")).findByText("Showing 57 of 57");
    const shown = within(column("New"))
      .getAllByRole("heading", { level: 3 })
      .map((h) => h.textContent);
    expect(shown).toHaveLength(57);
    expect(new Set(shown).size).toBe(57);
    for (let i = 4; i <= 60; i++) expect(shown).toContain(`Lead ${String(i).padStart(2, "0")}`);
    expect(within(column("New")).queryByRole("button", { name: "Load more" })).toBeNull();
  });
});

describe("LeadBoard job picker", () => {
  it("shows Retry, not a create link, when the job list fails to load", async () => {
    setup([lead("1")]);
    api.setJobs(() => refusal(500, "INTERNAL", "Something went wrong"));
    await screen.findByText("Lead 1");
    await chooseStage("Lead 1", "WON");

    expect(await within(card("Lead 1")).findByRole("button", { name: /Retry/ })).toBeInTheDocument();
    expect(within(card("Lead 1")).queryByText("create it now")).toBeNull();

    api.setJobs(json(200, { jobs: [] }));
    fireEvent.click(within(card("Lead 1")).getByRole("button", { name: /Retry/ }));
    expect(await within(card("Lead 1")).findByText("create it now")).toBeInTheDocument();
  });
});

describe("LeadBoard needs-attention panel", () => {
  const panel = () => screen.getByRole("region", { name: "Needs attention" });

  it("says nothing needs attention only for a whole, empty report", async () => {
    setup([]);
    expect(await within(panel()).findByText(/Nothing needs attention/)).toBeInTheDocument();
  });

  it("never reads a truncated kind as all clear", async () => {
    api = fakeApi([]);
    api.setOrphans(() =>
      json(200, { report: { kinds: { ...CLEAR.kinds, JOB_WITHOUT_LEAD: { items: [], count: 0, truncated: true } } } }),
    );
    vi.stubGlobal("fetch", api.fetcher);
    render(<LeadBoard />);

    expect(await within(panel()).findByText("This list may be incomplete.")).toBeInTheDocument();
    expect(within(panel()).queryByText(/Nothing needs attention/)).toBeNull();
  });

  it("shows a failed check as an error with Retry, not as clear", async () => {
    api = fakeApi([]);
    api.setOrphans(() => refusal(500, "INTERNAL", "Something went wrong"));
    vi.stubGlobal("fetch", api.fetcher);
    render(<LeadBoard />);

    expect(await within(panel()).findByRole("alert")).toHaveTextContent("Could not load this list");
    expect(within(panel()).queryByText(/Nothing needs attention/)).toBeNull();
    api.setOrphans(() => json(200, { report: CLEAR }));
    fireEvent.click(within(panel()).getByRole("button", { name: /Retry/ }));
    expect(await within(panel()).findByText(/Nothing needs attention/)).toBeInTheDocument();
  });

  const ONE_JOB_WITHOUT_LEAD = () =>
    json(200, {
      report: {
        kinds: {
          ...CLEAR.kinds,
          JOB_WITHOUT_LEAD: {
            items: [{ leadId: "1", stage: "NEW", clientId: "c-a", inspectionId: "j-1" }],
            count: 1,
            truncated: false,
          },
        },
      },
    });

  it("re-reads the report after a move, so a resolved warning goes away", async () => {
    api = fakeApi([lead("1")]);
    api.setOrphans(ONE_JOB_WITHOUT_LEAD);
    vi.stubGlobal("fetch", api.fetcher);
    render(<LeadBoard />);
    await within(panel()).findByText("Showing 1 of 1");

    api.setOrphans(() => json(200, { report: CLEAR }));
    await chooseStage("Lead 1", "CONTACTED");
    await move("Lead 1");
    expect(await within(panel()).findByText(/Nothing needs attention/)).toBeInTheDocument();
    expect(within(panel()).queryByText("Showing 1 of 1")).toBeNull();
  });

  it("re-reads the report on Reload, so a new warning is not hidden behind an old all-clear", async () => {
    setup([lead("1")]);
    await within(panel()).findByText(/Nothing needs attention/);

    api.setOrphans(ONE_JOB_WITHOUT_LEAD);
    fireEvent.click(screen.getByRole("button", { name: /^Reload$/ }));
    expect(await within(panel()).findByText("Showing 1 of 1")).toBeInTheDocument();
  });

  it("does not let an older report that answers late replace a newer one", async () => {
    api = fakeApi([lead("1")]);
    const late = gate();
    api.setOrphans(() => late.promise.then(() => ONE_JOB_WITHOUT_LEAD()) as unknown as Response);
    vi.stubGlobal("fetch", api.fetcher);
    render(<LeadBoard />);
    await screen.findByText("Lead 1");

    api.setOrphans(() => json(200, { report: CLEAR }));
    fireEvent.click(screen.getByRole("button", { name: /^Reload$/ }));
    await within(panel()).findByText(/Nothing needs attention/);

    await act(async () => late.release());
    expect(within(panel()).getByText(/Nothing needs attention/)).toBeInTheDocument();
    expect(within(panel()).queryByText("Showing 1 of 1")).toBeNull();
  });

  it("lists many open leads of one client as one line with a count, not one line each", async () => {
    api = fakeApi([]);
    const items = Array.from({ length: 50 }, (_, i) => ({ leadId: `l-${i}`, stage: "NEW", clientId: "c-a", inspectionId: null }));
    items.push({ leadId: "l-x", stage: "QUOTED", clientId: "c-a", inspectionId: null });
    items.push({ leadId: "l-y", stage: "NEW", clientId: "c-b", inspectionId: null });
    api.setOrphans(() =>
      json(200, {
        report: { kinds: { ...CLEAR.kinds, CLIENT_ARCHIVED: { items, count: 60, truncated: false } } },
      }),
    );
    vi.stubGlobal("fetch", api.fetcher);
    render(<LeadBoard />);
    await within(panel()).findByText("Showing 52 of 60");
    const rows = within(panel()).getAllByRole("listitem");
    expect(rows.map((r) => r.textContent)).toEqual(["50 New leads, client", "Quoted lead, client", "New lead, client"]);
  });

  it("keeps a row per job, so each job link stays its own line", async () => {
    api = fakeApi([]);
    const items = [
      { leadId: "l-1", stage: "NEW", clientId: "c-a", inspectionId: "j-1" },
      { leadId: "l-1", stage: "NEW", clientId: "c-a", inspectionId: "j-2" },
    ];
    api.setOrphans(() =>
      json(200, { report: { kinds: { ...CLEAR.kinds, JOB_WITHOUT_LEAD: { items, count: 2, truncated: false } } } }),
    );
    vi.stubGlobal("fetch", api.fetcher);
    render(<LeadBoard />);
    await within(panel()).findByText("Showing 2 of 2");
    expect(within(panel()).getAllByRole("link", { name: "job" })).toHaveLength(2);
  });

  it("explains won leads whose job was deleted", async () => {
    api = fakeApi([]);
    api.setOrphans(() =>
      json(200, {
        report: {
          kinds: {
            ...CLEAR.kinds,
            WON_JOB_GONE: {
              items: [{ leadId: "l-9", stage: "WON", clientId: "c-a", inspectionId: null }],
              count: 1,
              truncated: false,
            },
          },
        },
      }),
    );
    vi.stubGlobal("fetch", api.fetcher);
    render(<LeadBoard />);
    expect(await within(panel()).findByText(/Won leads cannot be relinked/)).toBeInTheDocument();
    expect(within(panel()).getByText("Showing 1 of 1")).toBeInTheDocument();
  });
});
