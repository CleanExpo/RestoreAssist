// @vitest-environment jsdom
/**
 * RA-8798: the SWMS panel. Every state it can show, driven through the real
 * browser owner (lib/swms/client.ts) with a stubbed fetch.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SwmsPanel } from "../SwmsPanel";

type Call = { url: string; method: string; body: unknown };
type Reply = { status: number; body: unknown };

const DRAFT = {
  inspectionId: "job-1",
  hazards: [
    {
      category: "slip",
      description: "Slip/trip hazard: wet floor surfaces",
      riskLevel: "MEDIUM",
      controls: ["Place wet floor signage at all entry points"],
      clauseRefs: ["ANSI/IICRC S500:2021 section 7.2"],
    },
    {
      category: "electrical",
      description: "Electrical hazard: power not isolated",
      riskLevel: "HIGH",
      controls: ["Isolate power at switchboard"],
      clauseRefs: ["ANSI/IICRC S500:2021 section 7.1"],
    },
  ],
  clauseRefs: [],
  stateWhsRefs: ["Work Health and Safety Act 2011 (Qld)"],
  signatoriesRequired: ["Site Supervisor", "Worker Representative"],
};

const NONE = {
  exists: false,
  revision: null,
  draft: null,
  unreadable: false,
  signedAt: null,
  signedByName: null,
  outOfDate: false,
  canEdit: true,
  canSign: true,
};
const UNSIGNED = { ...NONE, exists: true, revision: "rev-1", draft: DRAFT };
const SIGNED = {
  ...UNSIGNED,
  signedAt: "2026-12-01T03:00:00.000Z",
  signedAtLabel: "1 Dec 2026, 4:00 pm",
  signedByName: "Pat Lee",
};

let calls: Call[];
let getReplies: Reply[];
let postReply: Reply;
let signReply: Reply;
let failNetwork: boolean;

const json = (reply: Reply) =>
  ({
    ok: reply.status >= 200 && reply.status < 300,
    status: reply.status,
    json: async () => reply.body,
  }) as Response;

beforeEach(() => {
  calls = [];
  getReplies = [{ status: 200, body: { data: NONE } }];
  postReply = { status: 200, body: { data: UNSIGNED, outcome: "created" } };
  signReply = { status: 200, body: { data: SIGNED, outcome: "signed" } };
  failNetwork = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (failNetwork) throw new TypeError("Failed to fetch");
      const method = init?.method ?? "GET";
      calls.push({
        url,
        method,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (method === "POST") return json(url.endsWith("/sign") ? signReply : postReply);
      // The last GET reply repeats, so a reload shows the newest state.
      return json(getReplies.length > 1 ? (getReplies.shift() as Reply) : getReplies[0]);
    }) as unknown as typeof fetch,
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function renderPanel() {
  await act(async () => {
    render(<SwmsPanel inspectionId="job-1" />);
  });
}
const posts = () => calls.filter((c) => c.method === "POST");

describe("no SWMS yet", () => {
  it("says so and offers Create SWMS, which saves and then shows the hazards", async () => {
    await renderPanel();
    expect(screen.getByLabelText("SWMS status: Not created")).toBeTruthy();
    expect(screen.getByText(/This job has no SWMS yet/)).toBeTruthy();
    expect(calls).toEqual([
      { url: "/api/inspections/job-1/swms", method: "GET", body: undefined },
    ]);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Create SWMS" }));
    });
    expect(posts()).toEqual([
      { url: "/api/inspections/job-1/swms", method: "POST", body: {} },
    ]);
    expect(screen.getByText("Slip/trip hazard: wet floor surfaces")).toBeTruthy();
    expect(screen.getByLabelText("SWMS status: Not signed")).toBeTruthy();
  });

  it("shows no Create button to a person who cannot edit", async () => {
    getReplies = [{ status: 200, body: { data: { ...NONE, canEdit: false, canSign: false } } }];
    await renderPanel();
    expect(screen.queryByRole("button", { name: "Create SWMS" })).toBeNull();
    expect(screen.getByText(/owner or its assigned technician can create it/)).toBeTruthy();
  });
});

describe("a SWMS that is not signed", () => {
  beforeEach(() => {
    getReplies = [{ status: 200, body: { data: UNSIGNED } }];
  });

  it("shows hazards, controls, risk levels and the law it cites", async () => {
    await renderPanel();
    expect(screen.getByText("Electrical hazard: power not isolated")).toBeTruthy();
    expect(screen.getByText("Isolate power at switchboard")).toBeTruthy();
    expect(screen.getByLabelText("Risk level: HIGH")).toBeTruthy();
    expect(screen.getByLabelText("Risk level: MEDIUM")).toBeTruthy();
    expect(screen.getByText(/Work Health and Safety Act 2011 \(Qld\)/)).toBeTruthy();
    expect(screen.getByText(/Site Supervisor, Worker Representative/)).toBeTruthy();
  });

  it("Sign SWMS stays off until the person ticks that they have read it, then sends the revision", async () => {
    await renderPanel();
    const button = screen.getByRole("button", { name: "Sign SWMS" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(posts()).toEqual([]);

    fireEvent.click(screen.getByRole("checkbox"));
    expect(button.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(button);
    });
    expect(posts()).toEqual([
      {
        url: "/api/inspections/job-1/swms/sign",
        method: "POST",
        body: { revision: "rev-1" },
      },
    ]);
    expect(screen.getByLabelText("SWMS status: Signed")).toBeTruthy();
    expect(screen.getByText(/Signed by Pat Lee on/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign SWMS" })).toBeNull();
  });

  it("a person who cannot sign sees why and gets no Sign button", async () => {
    getReplies = [{ status: 200, body: { data: { ...UNSIGNED, canEdit: false, canSign: false } } }];
    await renderPanel();
    expect(screen.queryByRole("button", { name: "Sign SWMS" })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByText(/You can read this SWMS but not sign it/)).toBeTruthy();
  });

  it("hazards changed: no signing, Update SWMS saves without touching a signature", async () => {
    getReplies = [{ status: 200, body: { data: { ...UNSIGNED, outOfDate: true } } }];
    postReply = { status: 200, body: { data: { ...UNSIGNED, revision: "rev-2" }, outcome: "updated" } };
    await renderPanel();
    expect(screen.queryByRole("button", { name: "Sign SWMS" })).toBeNull();
    expect(screen.getByText(/hazards have changed since this SWMS was made/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Update SWMS" }));
    });
    expect(posts()).toEqual([
      { url: "/api/inspections/job-1/swms", method: "POST", body: {} },
    ]);
    expect(screen.getByRole("button", { name: "Sign SWMS" })).toBeTruthy();
  });

  it("a refused signing shows the server's words and reloads what is saved", async () => {
    signReply = {
      status: 409,
      body: { error: { code: "CONFLICT", message: "The SWMS changed after you opened it." } },
    };
    getReplies = [
      { status: 200, body: { data: UNSIGNED } },
      { status: 200, body: { data: { ...UNSIGNED, revision: "rev-9" } } },
    ];
    await renderPanel();
    fireEvent.click(screen.getByRole("checkbox"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Sign SWMS" }));
    });
    expect(screen.getByRole("alert").textContent).toBe("The SWMS changed after you opened it.");
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(2);
    expect(screen.getByLabelText("SWMS status: Not signed")).toBeTruthy();
  });
});

// The tick says "I have read every hazard and control above". It belongs to the
// text that was on screen when it was made, never to text that replaced it.
describe("the read tick belongs to the text it was made on", () => {
  const NEW_TEXT = {
    ...UNSIGNED,
    revision: "rev-9",
    draft: {
      ...DRAFT,
      hazards: [{ ...DRAFT.hazards[0], description: "Gas hazard: new on this job" }],
    },
  };
  const REFUSED = {
    status: 409,
    body: { error: { code: "CONFLICT", message: "The SWMS changed after you opened it." } },
  };
  const checkbox = () => screen.getByRole("checkbox");
  const signButton = () =>
    screen.getByRole("button", { name: "Sign SWMS" }) as HTMLButtonElement;

  beforeEach(() => {
    getReplies = [
      { status: 200, body: { data: UNSIGNED } },
      { status: 200, body: { data: NEW_TEXT } },
    ];
  });

  it("a refused signing that reloads new text clears the tick, so it cannot be signed unread", async () => {
    signReply = REFUSED;
    await renderPanel();
    fireEvent.click(checkbox());
    await act(async () => {
      fireEvent.click(signButton());
    });
    expect(screen.getByText("Gas hazard: new on this job")).toBeTruthy();
    expect(checkbox().getAttribute("aria-checked")).toBe("false");
    expect(signButton().disabled).toBe(true);
    await act(async () => {
      fireEvent.click(signButton());
    });
    expect(posts()).toHaveLength(1);

    // Ticking again signs the text now on screen.
    fireEvent.click(checkbox());
    await act(async () => {
      fireEvent.click(signButton());
    });
    expect(posts()[1].body).toEqual({ revision: "rev-9" });
  });

  it("a different job shown in the same panel starts unticked", async () => {
    const shown = render(<SwmsPanel inspectionId="job-1" />);
    await waitFor(() => expect(screen.getByRole("checkbox")).toBeTruthy());
    fireEvent.click(checkbox());
    await act(async () => {
      shown.rerender(<SwmsPanel inspectionId="job-2" />);
    });
    await waitFor(() => expect(screen.getByText("Gas hazard: new on this job")).toBeTruthy());
    expect(checkbox().getAttribute("aria-checked")).toBe("false");
    expect(signButton().disabled).toBe(true);
  });

  it("a reload that shows the same text keeps the tick", async () => {
    signReply = REFUSED;
    getReplies = [{ status: 200, body: { data: UNSIGNED } }];
    await renderPanel();
    fireEvent.click(checkbox());
    await act(async () => {
      fireEvent.click(signButton());
    });
    expect(checkbox().getAttribute("aria-checked")).toBe("true");
  });
});

describe("a signed SWMS", () => {
  it("shows who signed and when, and offers no way to change it", async () => {
    getReplies = [{ status: 200, body: { data: SIGNED } }];
    await renderPanel();
    expect(screen.getByLabelText("SWMS status: Signed")).toBeTruthy();
    expect(screen.getByText(/Signed by Pat Lee on/)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("hazards changed after signing: says so and Make new revision names the signed text", async () => {
    getReplies = [{ status: 200, body: { data: { ...SIGNED, outOfDate: true } } }];
    postReply = { status: 200, body: { data: { ...UNSIGNED, revision: "rev-2" }, outcome: "replaced" } };
    await renderPanel();
    expect(screen.getByText(/hazards have changed since this SWMS was signed/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Make new revision" }));
    });
    expect(posts()).toEqual([
      {
        url: "/api/inspections/job-1/swms",
        method: "POST",
        body: { replaceSignedRevision: "rev-1" },
      },
    ]);
    expect(screen.getByLabelText("SWMS status: Not signed")).toBeTruthy();
  });

  it("hazards changed, reader only: the notice shows with no button", async () => {
    getReplies = [
      { status: 200, body: { data: { ...SIGNED, outOfDate: true, canEdit: false, canSign: false } } },
    ];
    await renderPanel();
    expect(screen.getByText(/hazards have changed since this SWMS was signed/)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("a saved SWMS in an older format", () => {
  it("says it cannot be shown and offers the update, not a signature", async () => {
    getReplies = [
      { status: 200, body: { data: { ...UNSIGNED, draft: null, unreadable: true, outOfDate: true } } },
    ];
    await renderPanel();
    expect(screen.getByText(/older format and cannot be shown/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign SWMS" })).toBeNull();
    expect(screen.getByRole("button", { name: "Update SWMS" })).toBeTruthy();
  });
});

describe("a failed read is never shown as an empty SWMS", () => {
  it("a server error shows its message and Try again reloads", async () => {
    getReplies = [
      { status: 500, body: { error: { code: "INTERNAL", message: "Something went wrong" } } },
      { status: 200, body: { data: UNSIGNED } },
    ];
    await renderPanel();
    expect(screen.getByRole("alert").textContent).toContain("Something went wrong");
    expect(screen.queryByText(/This job has no SWMS yet/)).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    });
    await waitFor(() => expect(screen.getByLabelText("SWMS status: Not signed")).toBeTruthy());
  });

  it("a 200 that is not a SWMS view is an error", async () => {
    getReplies = [{ status: 200, body: { data: { hazards: [] } } }];
    await renderPanel();
    expect(screen.getByRole("alert").textContent).toContain("Could not load the SWMS");
    expect(screen.queryByText(/This job has no SWMS yet/)).toBeNull();
  });

  it("no connection shows a plain message", async () => {
    failNetwork = true;
    await renderPanel();
    expect(screen.getByRole("alert").textContent).toContain("Could not reach the server");
  });
});

describe("the Claims page link lands on the panel", () => {
  it("the panel carries the swms anchor in every state", async () => {
    await renderPanel();
    expect(document.getElementById("swms")).not.toBeNull();
  });

  it("scrolls to itself when the page was opened at #swms", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    window.location.hash = "#swms";
    await renderPanel();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    window.location.hash = "";
  });

  it("does not scroll when the page was opened without the anchor", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    await renderPanel();
    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});

describe("the panel shows only the latest answer for the job on screen", () => {
  it("shows the signing time exactly as the server wrote it", async () => {
    getReplies = [{ status: 200, body: { data: SIGNED } }];
    await renderPanel();
    expect(screen.getByText(/Signed by Pat Lee on 1 Dec 2026, 4:00 pm/)).toBeTruthy();
  });

  it("a slow answer for the previous job never replaces the current job", async () => {
    const waiting: Array<(response: Response) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () => new Promise<Response>((resolve) => waiting.push(resolve)),
      ) as unknown as typeof fetch,
    );
    let rerender!: ReturnType<typeof render>["rerender"];
    await act(async () => {
      ({ rerender } = render(<SwmsPanel inspectionId="job-1" />));
    });
    await act(async () => {
      rerender(<SwmsPanel inspectionId="job-2" />);
    });
    await act(async () => {
      waiting[1](json({ status: 200, body: { data: NONE } }));
    });
    await act(async () => {
      waiting[0](json({ status: 200, body: { data: SIGNED } }));
    });
    expect(screen.getByLabelText("SWMS status: Not created")).toBeTruthy();
    expect(screen.queryByText(/Signed by Pat Lee/)).toBeNull();
  });

  it("when the reload after a refusal fails, the old text and its Sign button are gone", async () => {
    getReplies = [
      { status: 200, body: { data: UNSIGNED } },
      { status: 500, body: { error: { message: "The server is busy" } } },
    ];
    signReply = {
      status: 409,
      body: { error: { code: "CONFLICT", message: "The SWMS changed after you opened it." } },
    };
    await renderPanel();
    await act(async () => {
      fireEvent.click(screen.getByRole("checkbox"));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Sign SWMS" }));
    });
    expect(screen.getByText(/Could not load the SWMS: The server is busy/)).toBeTruthy();
    expect(screen.getByText("The SWMS changed after you opened it.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign SWMS" })).toBeNull();
    expect(screen.queryByText("Slip/trip hazard: wet floor surfaces")).toBeNull();
  });
});
