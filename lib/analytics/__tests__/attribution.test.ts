import { describe, expect, it } from "vitest";
import {
  FIRST_TOUCH_COOKIE,
  setMarketing,
  signupAttribution,
  syncMarketing,
  parseFirstTouch,
} from "../attribution";

/** Existing campaign mapping cases run with an explicit opt-in. */
function runScript(opts: {
  url: string;
  referrer?: string;
  cookie?: string;
}): string {
  const u = new URL(opts.url);
  const { doc, writes, jar } = browser({ ra_marketing: "allow-v1" });
  if (opts.cookie) jar.set(FIRST_TOUCH_COOKIE, opts.cookie.split("=")[1]);
  doc.referrer = opts.referrer ?? "";
  setMarketing(doc, u, "allow");
  return writes.find((value) => value.startsWith("ra_ft=")) ?? opts.cookie ?? "";
}

function cookieValue(jar: string): string | undefined {
  const pair = jar.split(";")[0];
  return pair.startsWith(`${FIRST_TOUCH_COOKIE}=`)
    ? pair.slice(FIRST_TOUCH_COOKIE.length + 1 + "v1.".length)
    : undefined;
}

function browser(initial: Record<string, string> = {}) {
  const jar = new Map(Object.entries(initial));
  const writes: string[] = [];
  const doc = {
    referrer: "",
    get cookie() {
      return Array.from(jar, ([k, v]) => k + "=" + v).join("; ");
    },
    set cookie(value: string) {
      writes.push(value);
      const [k, v] = value.split(";")[0].split("=");
      if (v) jar.set(k, v);
      else jar.delete(k);
    },
  };
  const signup = () => signupAttribution(new Headers({ cookie: doc.cookie }));
  return { doc, signup, jar, writes };
}

describe("marketing consent", () => {
  const origin = "https://restoreassist.app";
  it.each(["", "decline-v1", "invalid"])("ignores a valid touch without permission %s", (pref) => {
    const { signup } = browser({
      ra_marketing: pref,
      ra_ft: "v1." + encodeURIComponent(JSON.stringify({ source: "stale" })),
    });
    expect(signup()).toBeNull();
  });

  it.each([true, false])("retains a refusal alongside an older permission (host first: %s)", (first) => {
    const host = browser();
    const older = "ra_marketing=allow-v1; ra_ft=v1." + encodeURIComponent(JSON.stringify({ source: "old" }));
    const doc = {
      referrer: "",
      get cookie() {
        const parts = first ? [host.doc.cookie, older] : [older, host.doc.cookie];
        return parts.filter(Boolean).join("; ");
      },
      set cookie(value: string) { host.doc.cookie = value; },
    };
    const page = new URL("/signup", origin);
    expect(setMarketing(doc, page, "decline")).toBe("unset");
    expect(host.jar.get("ra_marketing")).toBe("decline-v1");
    expect(syncMarketing(doc, page)).toBe("unset");
    expect(signupAttribution(new Headers({ cookie: doc.cookie }))).toBeNull();
  });

  it("attempts root expiry even if a second touch is visible", () => {
    const writes: string[] = [];
    let pref = "allow-v1";
    const doc = {
      referrer: "",
      get cookie() { return "ra_marketing=" + pref + "; ra_ft=v1.one; ra_ft=v1.two"; },
      set cookie(value: string) {
        writes.push(value);
        if (value.startsWith("ra_marketing=decline-v1")) pref = "decline-v1";
      },
    };
    expect(setMarketing(doc, new URL("/signup", origin), "decline")).toBe("unset");
    expect(pref).toBe("decline-v1");
    expect(writes).toContain("ra_ft=; Max-Age=0; Path=/; SameSite=Lax; Secure");
  });

  for (const path of ["/report-check", "/signup", "/pricing"]) {
    const page = new URL(path + "?utm_source=synthex&gclid=discard-me", origin);
    it("leaves " + path + " untracked until a choice", () => {
      const { doc, signup, writes } = browser();
      expect(syncMarketing(doc, page)).toBe("unset");
      expect(writes).toHaveLength(0);
      expect(signup()).toBeNull();
      expect(setMarketing(doc, page, "decline")).toBe("decline");
      syncMarketing(doc, new URL("/signup", origin));
      expect(signup()).toBeNull();
      expect(writes.join(" ")).not.toContain("synthex");
    });
    it("captures consented " + path + " once and forgets it on withdrawal", () => {
      const { doc, signup, jar, writes } = browser();
      expect(setMarketing(doc, page, "allow")).toBe("allow");
      expect(signup()).toMatchObject({ landing: path, source: "synthex" });
      expect(writes.join(" ")).not.toContain("discard-me");
      const first = jar.get(FIRST_TOUCH_COOKIE);
      const next = new URL("/signup?utm_source=next", origin);
      syncMarketing(doc, next);
      expect(jar.get(FIRST_TOUCH_COOKIE)).toBe(first);
      expect(setMarketing(doc, next, "decline")).toBe("decline");
      syncMarketing(doc, page);
      expect(jar.has(FIRST_TOUCH_COOKIE)).toBe(false);
      expect(signup()).toBeNull();
      setMarketing(doc, next, "allow");
      expect(signup()?.source).toBe("next");
    });
  }
  it("remembers a ref only after permission, and never one holding a click id", () => {
    const at = (query: string, choice: "allow" | "decline") => {
      const { doc, signup } = browser();
      setMarketing(doc, new URL("/signup?" + query, origin), choice);
      return signup()?.ref;
    };
    expect(at("ref=chatgpt", "allow")).toBe("chatgpt");
    expect(at("ref=chatgpt", "decline")).toBeUndefined();
    expect(at("gclid=abc123&ref=x-abc123", "allow")).toBeUndefined();
  });
  it.each(["", "decline-v1", "invalid"])("rejects legacy attribution with preference %s", (pref) => {
    const { doc, signup, jar } = browser({
      ra_marketing: pref,
      ra_ft: encodeURIComponent(JSON.stringify({ source: "old" })),
    });
    expect(signup()).toBeNull();
    syncMarketing(doc, new URL("/signup", origin));
    expect(jar.has(FIRST_TOUCH_COOKIE)).toBe(false);
  });
  it.each([
    ["gclid", "google-ads"],
    ["fbclid", "meta"],
    ["gbraid", "google-ads"],
    ["wbraid", "google-ads"],
  ])("drops every campaign label containing a decoded %s", (provider, source) => {
    const keys = ["source", "medium", "campaign", "content", "term"];
    for (const key of keys) {
      for (const label of ["synthetic ID", "prefix-synthetic ID-suffix", "x".repeat(124) + "synthetic ID"]) {
        const page = new URL("/report-check", origin);
        page.searchParams.append(provider, "");
        page.searchParams.append(provider, "synthetic ID");
        page.searchParams.append("utm_" + key, label);
        const { doc, jar, signup } = browser();
        expect(setMarketing(doc, page, "allow")).toBe("allow");
        const cookie = decodeURIComponent(jar.get(FIRST_TOUCH_COOKIE)!);
        expect(cookie).not.toContain("synthetic ID");
        expect(JSON.stringify(signup())).not.toContain("synthetic ID");
        expect(signup()?.source).toBe(source);
        if (key !== "source") expect(signup()).not.toHaveProperty(key);
      }
    }
  });

  it.each(["/report-check", "/signup", "/pricing"])("preserves distinct Unicode campaign labels on %s", (path) => {
    const page = new URL(path, origin);
    page.searchParams.set("utm_source", "café");
    page.searchParams.set("utm_campaign", "caf");
    page.searchParams.set("utm_content", "bad\u0000label");
    page.searchParams.set("utm_term", "😀".repeat(121));
    const { doc, signup } = browser();
    expect(setMarketing(doc, page, "allow")).toBe("allow");
    expect(signup()).toMatchObject({ source: "café", campaign: "caf", term: "😀".repeat(120) });
    expect(signup()).not.toHaveProperty("content");
  });

  it("keeps attribution when encoded Unicode labels exceed the browser cookie limit", () => {
    const page = new URL("/report-check", origin);
    const label = "😀".repeat(120);
    for (const key of ["source", "medium", "campaign", "content", "term"]) {
      page.searchParams.set("utm_" + key, label);
    }
    const { doc, jar, signup } = browser();
    const bounded = {
      referrer: "",
      get cookie() { return doc.cookie; },
      set cookie(value: string) {
        if (value.split(";", 1)[0].length <= 4096) doc.cookie = value;
      },
    };
    expect(setMarketing(bounded, page, "allow")).toBe("allow");
    expect(jar.get(FIRST_TOUCH_COOKIE)!.length).toBeLessThanOrEqual(3800);
    expect(signup()).toMatchObject({ source: label, medium: label, landing: "/report-check" });
    expect(signup()).not.toHaveProperty("term");
  });

  it("preserves joining characters in printable campaign labels", () => {
    const page = new URL("/report-check", origin);
    page.searchParams.set("utm_source", "👩‍🔧");
    page.searchParams.set("utm_term", "داده‌نما");
    const { doc, signup } = browser();
    expect(setMarketing(doc, page, "allow")).toBe("allow");
    expect(signup()).toMatchObject({ source: "👩‍🔧", term: "داده‌نما" });
  });

  it("normalises a label identically before storage and on signup", () => {
    const page = new URL("/report-check", origin);
    page.searchParams.set("utm_source", "x".repeat(119) + " z");
    const { doc, jar, signup } = browser();
    expect(setMarketing(doc, page, "allow")).toBe("allow");
    const raw = jar.get(FIRST_TOUCH_COOKIE)!.slice("v1.".length);
    expect(JSON.parse(decodeURIComponent(raw)).source).toBe("x".repeat(119));
    expect(signup()?.source).toBe("x".repeat(119));
  });

  it("rejects invalid choices without changing or collecting anything", () => {
    for (const value of [undefined, null, [], 0, -1, 1.5, NaN, Infinity, Number.MAX_VALUE, "", "invalid", "USD"]) {
      const { doc, writes, signup } = browser({ ra_marketing: "decline-v1" });
      expect(setMarketing(doc, new URL("/signup?utm_source=new", origin), value as "allow")).toBe("unset");
      expect(writes).toHaveLength(0);
      expect(signup()).toBeNull();
    }
  });

  it.each([
    ["fbclid", "meta"],
    ["gclid", "google-ads"],
  ])("keeps raw %s out of storage and preserves explicit source", (parameter, expected) => {
    const token = "synthetic-click-id";
    for (const explicit of [false, true]) {
      const { doc, signup } = browser();
      const url = new URL("/report-check", origin);
      url.searchParams.set(parameter, token);
      if (explicit) url.searchParams.set("utm_source", "explicit");
      expect(syncMarketing(doc, url)).toBe("unset");
      expect(doc.cookie).toBe("");
      expect(setMarketing(doc, url, "allow")).toBe("allow");
      expect(doc.cookie).not.toContain(token);
      expect(signup()?.source).toBe(explicit ? "explicit" : expected);
    }
  });

  it("does not renew either cookie when a visitor repeats an existing opt-in", () => {
    const { doc, signup, writes } = browser();
    const first = new URL("/report-check?utm_source=first", origin);
    const next = new URL("/signup?utm_source=repeat", origin);
    expect(setMarketing(doc, first, "allow")).toBe("allow");
    expect(writes).toHaveLength(2);
    expect(setMarketing(doc, next, "allow")).toBe("allow");
    expect(writes).toHaveLength(2);
    expect(signup()?.source).toBe("first");
  });

  it("replaces a damaged touch only on a fresh opt-in", () => {
    const { doc, signup, writes } = browser({ ra_marketing: "allow-v1", ra_ft: "v1.broken" });
    const page = new URL("/signup?utm_source=fresh", origin);
    syncMarketing(doc, page);
    expect(writes).toHaveLength(0);
    expect(signup()).toBeNull();
    expect(setMarketing(doc, page, "allow")).toBe("allow");
    expect(signup()?.source).toBe("fresh");
  });

  it("never reuses a surviving versioned touch after a refusal", () => {
    const state = browser({ ra_marketing: "decline-v1", ra_ft: "v1." + encodeURIComponent('{"source":"prior"}') });
    const doc = {
      referrer: "",
      get cookie() { return state.doc.cookie; },
      set cookie(value: string) {
        if (!value.startsWith("ra_ft=")) state.doc.cookie = value;
      },
    };
    expect(setMarketing(doc, new URL("/signup?utm_source=new", origin), "allow")).toBe("unset");
    expect(state.jar.get("ra_marketing")).toBe("decline-v1");
    expect(state.signup()).toBeNull();
  });

  it("never revives a legacy touch if deletion silently fails", () => {
    const state = browser({ ra_ft: encodeURIComponent(JSON.stringify({ source: "stale" })) });
    const doc = {
      referrer: "",
      get cookie() { return state.doc.cookie; },
      set cookie(value: string) {
        if (!value.startsWith("ra_ft=")) state.doc.cookie = value;
      },
    };
    expect(setMarketing(doc, new URL("/", origin), "allow")).toBe("unset");
    expect(state.signup()).toBeNull();
    state.jar.set("ra_marketing", "allow-v1");
    expect(state.signup()).toBeNull();
  });
  it("handles a percent sign when the request cookie is already decoded", () => {
    const { doc, jar, signup } = browser();
    setMarketing(doc, new URL("/signup?utm_campaign=50%25", origin), "allow");
    expect(signup()?.campaign).toBe("50%");
    jar.set("ra_ft", decodeURIComponent(jar.get("ra_ft")!));
    expect(signup()?.campaign).toBe("50%");
  });
  it.each(["silent", "throw", "readonly"])("does not resume tracking after %s refusal", (mode) => {
    const state = browser();
    const page = new URL("/report-check?utm_source=synthex", origin);
    expect(setMarketing(state.doc, page, "allow")).toBe("allow");
    const doc = {
      referrer: "",
      get cookie() { return state.doc.cookie; },
      set cookie(value: string) {
        if (value.startsWith("ra_marketing=decline-v1")) {
          if (mode === "throw") throw new Error("blocked");
          return;
        }
        if (mode === "readonly" && value.startsWith("ra_marketing=")) return;
        state.doc.cookie = value;
      },
    };
    expect(setMarketing(doc, page, "decline")).toBe("unset");
    if (mode !== "readonly") expect(state.jar.has("ra_marketing")).toBe(false);
    syncMarketing(doc, new URL("/signup?utm_source=other", origin));
    expect(state.jar.has("ra_ft")).toBe(false);
    expect(state.signup()).toBeNull();
  });

  it("keeps withdrawal available when the attribution cookie cannot be saved", () => {
    const state = browser();
    const page = new URL("/signup", origin);
    const doc = {
      referrer: "",
      get cookie() { return state.doc.cookie; },
      set cookie(value: string) {
        if (!value.startsWith("ra_ft=")) state.doc.cookie = value;
      },
    };
    expect(setMarketing(doc, page, "allow")).toBe("unset");
    expect(syncMarketing(doc, page)).toBe("allow");
    expect(state.signup()).toBeNull();
    expect(setMarketing(doc, page, "decline")).toBe("decline");
  });
  it("does not require cookies for signup", () => {
    const blocked = () => { throw new Error("blocked"); };
    const doc = { referrer: "", get cookie(): string { return blocked(); } };
    expect(setMarketing(doc, new URL("/", origin), "allow")).toBe("unset");
    expect(signupAttribution({ get: blocked })).toBeNull();
  });
});

describe("consented first touch", () => {
  it("stores UTM tags, external referrer host and landing path", () => {
    const jar = runScript({
      url: "https://restoreassist.app/pricing?utm_source=synthex&utm_medium=linkedin&utm_campaign=water-damage-oct",
      referrer: "https://www.linkedin.com/feed/?x=secret",
    });
    expect(jar).toContain("Max-Age=7776000");
    expect(jar).toContain("Secure");
    const parsed = parseFirstTouch(cookieValue(jar));
    expect(parsed).toMatchObject({
      source: "synthex",
      medium: "linkedin",
      campaign: "water-damage-oct",
      referrer: "www.linkedin.com",
      landing: "/pricing",
    });
    expect(parsed?.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("keeps the first touch: an existing cookie is never overwritten", () => {
    const existing = `${FIRST_TOUCH_COOKIE}=v1.${encodeURIComponent('{"source":"first"}')}`;
    const jar = runScript({
      url: "https://restoreassist.app/?utm_source=second",
      cookie: existing,
    });
    expect(jar).toBe(existing);
  });

  it("drops same-site referrers and maps click ids to a source", () => {
    const jar = runScript({
      url: "https://restoreassist.app/signup?gclid=abc",
      referrer: "https://restoreassist.app/features",
    });
    const parsed = parseFirstTouch(cookieValue(jar));
    expect(parsed?.source).toBe("google-ads");
    expect(parsed?.referrer).toBeUndefined();
    expect(parsed?.landing).toBe("/signup");
  });
});

describe("parseFirstTouch", () => {
  it("returns null for missing, malformed or non-object values", () => {
    expect(parseFirstTouch(undefined)).toBeNull();
    expect(parseFirstTouch("not-json")).toBeNull();
    expect(parseFirstTouch(encodeURIComponent("[1,2]"))).toBeNull();
    expect(parseFirstTouch(encodeURIComponent("{}"))).toBeNull();
  });

  it("keeps only known string keys, strips control characters and clamps length", () => {
    const raw = encodeURIComponent(
      JSON.stringify({
        source: "evil\u0000\nsource",
        campaign: "x".repeat(500),
        medium: 42,
        injected: "nope",
      }),
    );
    const parsed = parseFirstTouch(raw);
    expect(parsed).toEqual({ source: "evilsource", campaign: "x".repeat(120) });
  });
});
