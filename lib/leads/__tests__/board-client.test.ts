/**
 * RA-8011 Slice C: the board's API calls and refusal messages.
 *
 * The fake server keeps leads and enforces the real PATCH rule: If-Match
 * must equal the lead's current ETag, built by the server's own `leadEtag`,
 * or the answer is the real 409 body. So a client that sent a hand-built or
 * stale tag fails here, not only in production.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const reported = vi.hoisted(() => vi.fn());
vi.mock("@/lib/observability", () => ({ reportClientError: reported }));

import {
  BOARD_PAGE_SIZE,
  MESSAGES,
  describeFailure,
  failureText,
  fetchColumn,
  fetchJobChoices,
  fetchOrphans,
  mergeById,
  moveLead,
  orphanReportIsClear,
  type BoardLead,
} from "../board-client";
import { leadEtag } from "../lead-dto";

const T0 = "2026-12-07T01:00:00.000Z";

function lead(id: string, fields: Partial<BoardLead> = {}): BoardLead {
  return {
    id,
    clientId: "c-a",
    stage: "NEW",
    source: "PHONE",
    summary: "Burst pipe",
    inspectionId: null,
    stageChangedAt: T0,
    createdAt: T0,
    updatedAt: T0,
    ...fields,
  };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const refusal = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
  json(status, { error: { code, message, eventId: "evt-123", ...extra } });

/** A server holding leads, answering PATCH by the real compare-and-set rule. */
function fakeServer(initial: BoardLead[]) {
  const leads = new Map(initial.map((l) => [l.id, { ...l }]));
  const calls: { url: string; init?: RequestInit }[] = [];
  let clock = Date.parse(T0);
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const id = decodeURIComponent(url.split("/api/leads/")[1] ?? "");
    const current = leads.get(id);
    if (init?.method === "PATCH") {
      if (!current) return refusal(404, "NOT_FOUND", "Lead not found");
      const ifMatch = new Headers(init.headers).get("if-match");
      if (ifMatch !== leadEtag(new Date(current.updatedAt))) {
        return refusal(409, "CONFLICT", "This lead changed since you opened it. Reload and try again.");
      }
      clock += 1000;
      const patch = JSON.parse(String(init.body)) as Partial<BoardLead>;
      const next = { ...current, ...patch, updatedAt: new Date(clock).toISOString() };
      leads.set(id, next);
      return json(200, { lead: next });
    }
    if (current) return json(200, { lead: current });
    return refusal(404, "NOT_FOUND", "Lead not found");
  });
  return { fetcher: fetcher as unknown as typeof fetch, calls, leads };
}

beforeEach(() => {
  reported.mockReset();
});

describe("moveLead: the stale check is always on", () => {
  it("sends If-Match exactly as the server's leadEtag of what the board last saw", async () => {
    const server = fakeServer([lead("l-1")]);
    const out = await moveLead(lead("l-1"), { stage: "CONTACTED" }, { fetcher: server.fetcher });
    expect(out.ok).toBe(true);
    const sent = new Headers(server.calls[0].init?.headers).get("if-match");
    expect(sent).toBe(`"${T0}"`);
    expect(JSON.parse(String(server.calls[0].init?.body))).toEqual({ stage: "CONTACTED" });
  });

  it("two moves in a row both land when each uses the lead the last one returned", async () => {
    const server = fakeServer([lead("l-1")]);
    const first = await moveLead(lead("l-1"), { stage: "CONTACTED" }, { fetcher: server.fetcher });
    if (!first.ok) throw new Error("first move refused");
    const second = await moveLead(first.lead, { stage: "QUOTED" }, { fetcher: server.fetcher });
    expect(second).toMatchObject({ ok: true, lead: { stage: "QUOTED" } });
  });

  it("a move from an old copy is refused with the server's message and a reload", async () => {
    const server = fakeServer([lead("l-1")]);
    await moveLead(lead("l-1"), { stage: "CONTACTED" }, { fetcher: server.fetcher });
    const stale = await moveLead(lead("l-1"), { stage: "QUOTED" }, { fetcher: server.fetcher });
    expect(stale).toMatchObject({
      ok: false,
      status: 409,
      reload: true,
      message: "This lead changed since you opened it. Reload and try again.",
    });
    expect(server.leads.get("l-1")?.stage).toBe("CONTACTED");
  });
});

/** The PATCH reaches the server and lands, then its reply is lost. */
function landsThenLost(server: ReturnType<typeof fakeServer>) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PATCH") {
      await server.fetcher(input, init);
      throw new TypeError("Failed to fetch");
    }
    return server.fetcher(input, init);
  }) as unknown as typeof fetch;
}

/** The PATCH never leaves; meanwhile another writer changed the lead. */
function lostBeforeDispatch(server: ReturnType<typeof fakeServer>, other: Partial<BoardLead> & Record<string, unknown>) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PATCH") {
      const id = decodeURIComponent(String(input).split("/api/leads/")[1] ?? "");
      const current = server.leads.get(id)!;
      server.leads.set(id, { ...current, ...other, updatedAt: "2026-12-07T02:00:00.000Z" });
      throw new TypeError("Failed to fetch");
    }
    return server.fetcher(input, init);
  }) as unknown as typeof fetch;
}

describe("moveLead: a lost reply is read back, never guessed", () => {
  it("a network failure whose move did land counts as done", async () => {
    const server = fakeServer([lead("l-1")]);
    const out = await moveLead(lead("l-1"), { stage: "CONTACTED" }, { fetcher: landsThenLost(server) });
    expect(out).toMatchObject({ ok: true, lead: { stage: "CONTACTED" } });
    if (!out.ok) throw new Error("move should have counted");
    expect(out.lead.updatedAt).not.toBe(T0);
    expect(reported).toHaveBeenCalledWith(expect.any(TypeError), expect.objectContaining({ stage: "leads-board-move" }));
  });

  it("a lost Won move is confirmed only by its own job", async () => {
    const landed = fakeServer([lead("l-1")]);
    const ok = await moveLead(lead("l-1"), { stage: "WON", inspectionId: "job-a" }, { fetcher: landsThenLost(landed) });
    expect(ok).toMatchObject({ ok: true, lead: { stage: "WON", inspectionId: "job-a" } });

    const other = fakeServer([lead("l-1")]);
    const out = await moveLead(lead("l-1"), { stage: "WON", inspectionId: "job-a" }, {
      fetcher: lostBeforeDispatch(other, { stage: "WON", inspectionId: "job-b" }),
    });
    expect(out).toMatchObject({ ok: false, message: MESSAGES.unconfirmed, reload: true });
  });

  it("a lost Lost move is confirmed only by its own reason", async () => {
    const landed = fakeServer([lead("l-1")]);
    const ok = await moveLead(lead("l-1"), { stage: "LOST", lostReason: "Timing" }, { fetcher: landsThenLost(landed) });
    expect(ok).toMatchObject({ ok: true, lead: { stage: "LOST" } });

    const other = fakeServer([lead("l-1")]);
    const out = await moveLead(lead("l-1"), { stage: "LOST", lostReason: "Timing" }, {
      fetcher: lostBeforeDispatch(other, { stage: "LOST", lostReason: "Price" }),
    });
    expect(out).toMatchObject({ ok: false, message: MESSAGES.unconfirmed, reload: true });
  });

  it("a lead already in the target stage, unchanged since the board read it, is not a landed move", async () => {
    const server = fakeServer([lead("l-1", { stage: "CONTACTED" })]);
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PATCH") throw new TypeError("Failed to fetch");
      return server.fetcher(input, init);
    }) as unknown as typeof fetch;
    const out = await moveLead(lead("l-1", { stage: "CONTACTED" }), { stage: "CONTACTED" }, { fetcher });
    expect(out).toMatchObject({ ok: false, message: MESSAGES.unconfirmed, reload: true });
  });

  it("a confirmed lead keeps the board's shape: no loss reason or notes reach the card", async () => {
    const server = fakeServer([lead("l-1")]);
    const out = await moveLead(lead("l-1"), { stage: "LOST", lostReason: "Timing" }, { fetcher: landsThenLost(server) });
    if (!out.ok) throw new Error("move should have counted");
    expect(out.lead).not.toHaveProperty("lostReason");
    expect(out.lead).not.toHaveProperty("notes");
  });

  it("a 5xx whose move did not land says it could not confirm, with a reload", async () => {
    const server = fakeServer([lead("l-1")]);
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "PATCH" ? refusal(503, "INTERNAL", "Internal server error") : server.fetcher(input, init),
    ) as unknown as typeof fetch;
    const out = await moveLead(lead("l-1"), { stage: "QUOTED" }, { fetcher });
    expect(out).toMatchObject({ ok: false, message: MESSAGES.unconfirmed, reload: true });
    expect(out).toMatchObject({ eventId: "evt-123" });
    if (out.ok) throw new Error("move should have failed");
    expect(failureText(out)).toBe(`${MESSAGES.unconfirmed} Error ID evt-123.`);
  });

  it("a timed-out move is read back", async () => {
    const server = fakeServer([lead("l-1")]);
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== "PATCH") return server.fetcher(input, init);
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    }) as unknown as typeof fetch;
    const out = await moveLead(lead("l-1"), { stage: "QUOTED" }, { fetcher, timeoutMs: 20 });
    expect(out).toMatchObject({ ok: false, message: MESSAGES.unconfirmed });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe("describeFailure: each refusal says what to do", () => {
  it.each([
    [401, { code: "UNAUTHORIZED", message: "Unauthorized" }, { signIn: true, message: MESSAGES.signIn }],
    [409, { code: "LEAD_WON_FINAL", message: "A won lead cannot be moved." }, { reload: false, message: "A won lead cannot be moved." }],
    [409, { code: "INSPECTION_ALREADY_WON", message: "That job is already linked." }, { reload: false }],
    [409, { code: "CONFLICT", message: "Your access changed." }, { reload: true, message: "Your access changed." }],
    [403, { code: "LEAD_READ_ONLY", message: "You can view this lead but not change it." }, { readOnly: true }],
    [404, { code: "NOT_FOUND", message: "Job not found", fields: { inspectionId: "Choose the job." } }, { message: MESSAGES.wrongJob }],
    [400, { code: "VALIDATION", message: "Check the lead details.", fields: { lostReason: "Give a reason." } }, { message: "Give a reason." }],
    [500, { code: "INTERNAL", message: "Internal server error" }, { message: MESSAGES.moveFailed, reload: false }],
  ] as const)("%i %o", (status, error, expected) => {
    expect(describeFailure(status, { error })).toMatchObject(expected);
  });

  it("a generic failure shows its error ID so support can find it", () => {
    expect(failureText(describeFailure(500, { error: { code: "INTERNAL", message: "x", eventId: "evt-9" } }))).toBe(
      `${MESSAGES.moveFailed} Error ID evt-9.`,
    );
  });
});

describe("fetchColumn: a failed load is never an empty column", () => {
  it("asks for the caller's own organisation, 50 at a time", async () => {
    const fetcher = vi.fn(async () =>
      json(200, { leads: [], pagination: { page: 1, limit: 50, total: 0, pages: 0 } }),
    ) as unknown as typeof fetch;
    await fetchColumn("QUOTED", 2, { fetcher });
    const url = new URL(String((fetcher as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]), "http://x");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      stage: "QUOTED",
      page: "2",
      limit: String(BOARD_PAGE_SIZE),
      scope: "own",
    });
  });

  it("a refused load is a failure with a message, not zero leads", async () => {
    const out = await fetchColumn("NEW", 1, {
      fetcher: (async () => refusal(500, "INTERNAL", "Internal server error")) as unknown as typeof fetch,
    });
    expect(out).toMatchObject({ ok: false, message: MESSAGES.loadFailed });
  });

  it("a thrown load is reported and is a failure", async () => {
    const out = await fetchColumn("NEW", 1, {
      fetcher: (async () => {
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch,
    });
    expect(out).toMatchObject({ ok: false, message: MESSAGES.loadFailed });
    expect(reported).toHaveBeenCalledWith(expect.any(TypeError), expect.objectContaining({ stage: "leads-board-list" }));
  });

  it("a reply that is not a list is a failure, not an empty column", async () => {
    const out = await fetchColumn("NEW", 1, {
      fetcher: (async () => json(200, { nope: true })) as unknown as typeof fetch,
    });
    expect(out.ok).toBe(false);
  });
});

describe("paging and the orphan panel", () => {
  it("mergeById keeps each lead once, in the order first seen", () => {
    expect(mergeById([lead("a"), lead("b")], [lead("b"), lead("c")]).map((l) => l.id)).toEqual(["a", "b", "c"]);
  });

  it("a truncated kind is never all-clear, even with nothing listed", () => {
    const kinds = {
      CLIENT_ARCHIVED: { items: [], count: 0, truncated: false },
      CLIENT_OWNER_LEFT: { items: [], count: 0, truncated: false },
      WON_JOB_GONE: { items: [], count: 0, truncated: false },
      WON_JOB_DETACHED: { items: [], count: 0, truncated: true },
      JOB_WITHOUT_LEAD: { items: [], count: 0, truncated: false },
    };
    expect(orphanReportIsClear({ kinds })).toBe(false);
    expect(orphanReportIsClear({ kinds: { ...kinds, WON_JOB_DETACHED: { items: [], count: 0, truncated: false } } })).toBe(true);
  });

  it("a failed orphan or job-choice load is a failure, not an empty answer", async () => {
    const fetcher = (async () => refusal(500, "INTERNAL", "Internal server error")) as unknown as typeof fetch;
    expect(await fetchOrphans(fetcher)).toMatchObject({ ok: false });
    expect(await fetchJobChoices("l-1", fetcher)).toMatchObject({ ok: false });
  });
});
