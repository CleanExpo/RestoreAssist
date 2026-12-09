import { describe, expect, it } from "vitest";
import { triagePhotos } from "../photos";
import { buildForensicReport, FORENSIC_REPORT_SECTIONS } from "../report";
import { buildScopeOfWorks } from "../scope";
import { buildSwms } from "../swms";
import { buildReminders } from "../reminders";
import { findPlaceholder } from "../placeholder-guard";

const photo = (over: Record<string, unknown> = {}) => ({
  id: "p1",
  takenAt: "2026-12-04T09:15:00+10:00",
  phase: "before" as const,
  relevant: true as boolean | null,
  caption: "Stained flooring near the doorway",
  ...over,
});

describe("triagePhotos", () => {
  it("keeps only reviewed, relevant photos that have a caption", () => {
    const r = triagePhotos([
      photo({ id: "keep" }),
      photo({ id: "unrelated", relevant: false }),
      photo({ id: "unreviewed", relevant: null }),
      photo({ id: "nocaption", caption: "  " }),
    ]);
    expect(r.included.map((p) => p.id)).toEqual(["keep"]);
    expect(r.excluded.map((p) => p.id).sort()).toEqual(["nocaption", "unrelated"]);
    expect(r.unreviewed.map((p) => p.id)).toEqual(["unreviewed"]);
    expect(r.readyForReport).toBe(false);
  });

  it("is ready for the report only when nothing is unreviewed", () => {
    expect(triagePhotos([photo()]).readyForReport).toBe(true);
  });
});

describe("findPlaceholder", () => {
  it.each(["TBC", "to be confirmed", "[insert name]", "lorem ipsum", "XXX", "N/A - check"])(
    "flags %s",
    (text) => expect(findPlaceholder(`Note: ${text}`)).not.toBeNull(),
  );
  it("passes ordinary text", () => {
    expect(findPlaceholder("Surfaces wiped and sealed.")).toBeNull();
  });
});

describe("buildForensicReport", () => {
  const facts = {
    instruction: { receivedOn: "2026-12-04", priority: "Urgent" },
    summary: "Biohazard clean completed in the main room.",
    before: ["Contamination visible on the floor."],
    during: ["Surfaces cleaned and treated."],
    waste: ["Waste double bagged and removed to the tip."],
    after: ["Area cleaned and sealed."],
    photos: triagePhotos([photo(), photo({ id: "p2", phase: "during", takenAt: "2026-12-05T10:00:00+10:00" })]),
    nextVisit: { date: "2026-12-09", purpose: "Remove ozone unit" },
    siteAccess: "Caretaker key collected and returned; door locked on leaving.",
    signOff: { name: "Site technician", date: "2026-12-05" },
  };

  it("emits the sections in the proven order", () => {
    const r = buildForensicReport(facts);
    expect(r.sections.map((s) => s.title)).toEqual([...FORENSIC_REPORT_SECTIONS]);
  });

  it("omits a section with no facts rather than inventing text", () => {
    const r = buildForensicReport({ ...facts, waste: [], nextVisit: undefined, signOff: undefined });
    const titles = r.sections.map((s) => s.title);
    expect(titles).not.toContain("Waste and disposal");
    expect(titles).not.toContain("Scheduled next visit");
    expect(titles).not.toContain("Sign-off");
  });

  it("groups the photo record by phase then capture date", () => {
    const rec = buildForensicReport(facts).sections.find((s) => s.title === "Photo record");
    expect(rec?.lines.join("\n")).toMatch(/Before[\s\S]*2026-12-04[\s\S]*During[\s\S]*2026-12-05/);
  });

  it("refuses to build while photos are still unreviewed", () => {
    expect(() =>
      buildForensicReport({ ...facts, photos: triagePhotos([photo({ relevant: null })]) }),
    ).toThrow(/unreviewed/i);
  });

  it("refuses any placeholder text", () => {
    expect(() => buildForensicReport({ ...facts, summary: "Result TBC" })).toThrow(/placeholder/i);
  });
});

describe("buildScopeOfWorks", () => {
  it("numbers works and always ends with a completion notice step", () => {
    const s = buildScopeOfWorks({
      works: [
        { description: "Clean and treat surfaces", date: "2026-12-04", status: "Done" },
        { description: "Remove ozone unit", date: "2026-12-09", status: "Scheduled" },
      ],
    });
    expect(s.items.map((i) => i.number)).toEqual([1, 2, 3]);
    expect(s.items[2]).toMatchObject({ description: "Completion notice sent to client", status: "Pending" });
  });

  it("marks the completion notice Done only when a sent date is given", () => {
    const s = buildScopeOfWorks({ works: [], completionNoticeSentOn: "2026-12-10" });
    expect(s.items[0]).toMatchObject({ status: "Done", date: "2026-12-10" });
  });

  it("refuses a Done item with no date", () => {
    expect(() =>
      buildScopeOfWorks({ works: [{ description: "x", status: "Done" }] }),
    ).toThrow(/date/i);
  });
});

describe("buildSwms", () => {
  const controls = {
    ppe: ["Disposable coveralls", "P2 respirator"],
    doubleBagMicron: 50,
    vehiclePlasticMicron: 100,
    ozoneRemoval: true,
    sealer: true,
    keyReturn: true,
  };

  it("writes only the controls the operator supplied", () => {
    const s = buildSwms({ controls: { ppe: ["Gloves"] }, today: "2026-12-07" });
    const text = s.controls.join("\n");
    expect(text).toContain("Gloves");
    expect(text).not.toMatch(/ozone|sealer|bag/i);
  });

  it("states the supplied controls", () => {
    const text = buildSwms({ controls, today: "2026-12-07" }).controls.join("\n");
    expect(text).toMatch(/50 micron/);
    expect(text).toMatch(/100 micron/);
    expect(text).toMatch(/ozone/i);
    expect(text).toMatch(/key/i);
  });

  it("is never backdated", () => {
    expect(() => buildSwms({ controls, today: "2026-12-07", issuedOn: "2026-12-04" })).toThrow(/backdat/i);
  });

  it("says plainly when it was issued after works began", () => {
    const s = buildSwms({ controls, today: "2026-12-07", worksStartedOn: "2026-12-04" });
    expect(s.issuedOn).toBe("2026-12-07");
    expect(s.issueNote).toMatch(/issued on 2026-12-07/i);
    expect(s.issueNote).toMatch(/after works began on 2026-12-04/i);
  });
});

describe("buildReminders", () => {
  const open = {
    photosTaken: false,
    handoverConditionRecorded: false,
    crewAndHoursRecorded: false,
    swmsIssuedOn: null,
    completionNoticeSent: false,
    invoiceSent: false,
    nextVisitDate: "2026-12-09",
    today: "2026-12-07",
  };

  it("lists every open gap and the next visit", () => {
    const ids = buildReminders(open).map((r) => r.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "photos", "handover-condition", "crew-hours", "swms-issue-date",
        "completion-notice", "invoice-send", "next-visit",
      ]),
    );
  });

  it("is quiet when everything is done", () => {
    expect(
      buildReminders({
        ...open, photosTaken: true, handoverConditionRecorded: true, crewAndHoursRecorded: true,
        swmsIssuedOn: "2026-12-07", completionNoticeSent: true, invoiceSent: true, nextVisitDate: null,
      }),
    ).toEqual([]);
  });

  it("never emails the client", () => {
    for (const r of buildReminders(open)) {
      expect(r.channel).toBe("in_app");
      expect(r.notifiesClient).toBe(false);
    }
  });
});
