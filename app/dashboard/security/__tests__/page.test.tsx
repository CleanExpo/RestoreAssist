// @vitest-environment jsdom
/** RA-8776 - /dashboard/security. The routes have their own tests; here fetch is a stand-in. */
import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock("react-hot-toast", () => ({ default: toast }));
vi.mock("next/image", () => ({
  default: (p: { src: string; alt: string }) =>
    React.createElement("img", { src: p.src, alt: p.alt }),
}));

import SecurityPage from "../page";

type Answer = { status?: number; json?: unknown } | Error;
let answers: Record<string, Answer>;
let calls: { path: string; body: any }[];

const on = (extra = {}) => ({
  json: { enabled: true, hasPassword: true, recoveryCodesLeft: 10, ...extra },
});
const off = { json: { enabled: false, hasPassword: true, recoveryCodesLeft: 0 } };
const codes = Array.from({ length: 10 }, (_, i) => `CODE${i}-CODE${i}`);

beforeEach(() => {
  toast.error.mockReset();
  toast.success.mockReset();
  calls = [];
  answers = { status: off };
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = url.split("/").pop()!;
    calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : null });
    const a = answers[path];
    if (a instanceof Error || !a) throw a ?? new Error(`no answer for ${url}`);
    return new Response(JSON.stringify(a.json ?? {}), { status: a.status ?? 200 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const button = (name: string) =>
  screen.queryByRole("button", { name }) as HTMLButtonElement | null;
const shownCodes = () =>
  screen.queryAllByRole("listitem").map((li) => li.textContent);

async function startSetup() {
  answers.setup = {
    json: {
      otpauthUrl: "x",
      qrDataUrl: "data:x",
      manualEntryKey: "shown-key",
      pending: "sealed-value",
    },
  };
  render(<SecurityPage />);
  fireEvent.click(await screen.findByText("Set up 2FA"));
  fireEvent.change(await screen.findByLabelText(/Step 2/), {
    target: { value: "123456" },
  });
}
async function turnOn() {
  await startSetup();
  answers.enable = { json: { success: true, recoveryCodes: codes } };
  answers.status = on();
  fireEvent.click(button("Verify & turn on")!);
  await screen.findByText("Save your recovery codes");
}

describe("three states", () => {
  it.each<[string, Answer]>([
    ["the server fails", { status: 500 }],
    ["the network fails", new Error("offline")],
    ["the reply is empty", { json: {} }],
    ["the reply is null", { json: null }],
    ["one field is missing", { json: { enabled: false, hasPassword: true } }],
  ])("unknown when %s: only Try again", async (_what, answer) => {
    answers.status = answer;
    render(<SecurityPage />);
    await screen.findByText("We could not check your two-factor setting");
    expect(screen.queryAllByRole("button").map((b) => b.textContent)).toEqual([
      "Try again",
    ]);
    expect(document.body.textContent).not.toMatch(/authentication is (on|off)/);

    answers.status = on();
    fireEvent.click(button("Try again")!);
    await screen.findByText("Two-factor authentication is on");
    expect(button("Set up 2FA")).toBeNull();
  });

  it("off: set up only", async () => {
    render(<SecurityPage />);
    await screen.findByText("Two-factor authentication is off");
    expect(button("Set up 2FA")).not.toBeNull();
    expect(button("Disable 2FA")).toBeNull();
    expect(button("Make new recovery codes")).toBeNull();
  });

  it("RA-8813 off with no password: the reason, and no set up", async () => {
    answers.status = {
      json: { enabled: false, hasPassword: false, recoveryCodesLeft: 0 },
    };
    render(<SecurityPage />);
    await screen.findByText("Two-factor authentication is off");
    expect(
      screen.getByText(/can only be turned on for an account that signs in with a password/),
    ).toBeTruthy();
    expect(button("Set up 2FA")).toBeNull();
    expect(screen.queryAllByRole("button")).toEqual([]);
  });

  it("a tab left open: a 409 from set up shows the real state", async () => {
    render(<SecurityPage />);
    const start = await screen.findByText("Set up 2FA");
    answers.setup = { status: 409, json: { error: { message: "already on" } } };
    answers.status = on();
    fireEvent.click(start);
    await screen.findByText("Two-factor authentication is on");
    expect(toast.error).toHaveBeenCalledWith("already on");
  });

  it.each([["on", on()], ["off", off]])(
    "%s: says what is true about signing in and the phone app",
    async (state, answer) => {
      answers.status = answer;
      render(<SecurityPage />);
      await screen.findByText(`Two-factor authentication is ${state}`);
      const text = document.body.textContent!.replace(/\s+/g, " ");
      expect(text).toContain("signing in on the web asks for a 6-digit code");
      expect(text).toContain("The phone app does not accept accounts");
      expect(text).not.toContain("not switched on yet");
      expect(text).not.toContain("future update");
    },
  );
});

describe("recovery codes after turning on", () => {
  it("sends the code with the sealed value, then shows all 10 until ticked", async () => {
    await turnOn();
    expect(calls.find((c) => c.path === "enable")!.body).toEqual({
      code: "123456",
      pending: "sealed-value",
    });
    await screen.findByText("Two-factor authentication is on");
    expect(shownCodes()).toEqual(codes);
    expect(button("Disable 2FA")).toBeNull();

    const done = button("Done")!;
    expect(done.disabled).toBe(true);
    fireEvent.click(done);
    expect(shownCodes()).toEqual(codes);

    fireEvent.click(screen.getByLabelText("I have saved these codes"));
    expect(done.disabled).toBe(false);
    fireEvent.click(done);
    expect(shownCodes()).toEqual([]);
    expect(button("Disable 2FA")).not.toBeNull();
  });

  it("keeps the codes when the state cannot be read afterwards", async () => {
    await startSetup();
    answers.enable = { json: { recoveryCodes: codes } };
    answers.status = new Error("offline");
    fireEvent.click(button("Verify & turn on")!);
    await screen.findByText("We could not check your two-factor setting");
    expect(shownCodes()).toEqual(codes);
  });

  it("copies all the codes; a refused clipboard says so and keeps them", async () => {
    await turnOn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    fireEvent.click(button("Copy codes")!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(codes.join("\n")));

    vi.stubGlobal("navigator", {});
    fireEvent.click(button("Copy codes")!);
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(shownCodes()).toEqual(codes);
  });

  it("downloads all the codes; a failed download says so and keeps them", async () => {
    await turnOn();
    let blob: Blob | undefined;
    const create = vi.fn((b: Blob) => ((blob = b), "blob:x"));
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: vi.fn() });
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    fireEvent.click(button("Download codes")!);
    expect(click).toHaveBeenCalledTimes(1);
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(blob!);
    });
    for (const code of codes) expect(text).toContain(code);

    create.mockImplementation(() => {
      throw new Error("no");
    });
    fireEvent.click(button("Download codes")!);
    expect(toast.error).toHaveBeenCalled();
    expect(shownCodes()).toEqual(codes);
    click.mockRestore();
  });

  it("closing the tab asks first while the codes are shown", async () => {
    const leave = () =>
      !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    await turnOn();
    expect(leave()).toBe(true);
    fireEvent.click(screen.getByLabelText("I have saved these codes"));
    fireEvent.click(button("Done")!);
    expect(leave()).toBe(false);
  });

  it.each<[string, Answer]>([
    ["the reply is lost", new Error("offline")],
    ["the reply has no codes", { json: {} }],
  ])("when %s it shows the real state and a way to make codes", async (_w, a) => {
    await startSetup();
    answers.enable = a;
    answers.status = on();
    fireEvent.click(button("Verify & turn on")!);
    await screen.findByText("Two-factor authentication is on");
    expect(toast.error).toHaveBeenCalled();
    expect(button("Make new recovery codes")).not.toBeNull();
  });

  it("RA-8813 a 409 for no password closes the open set up and shows the reason", async () => {
    await startSetup();
    answers.enable = { status: 409, json: { error: { message: "no password" } } };
    answers.status = {
      json: { enabled: false, hasPassword: false, recoveryCodesLeft: 0 },
    };
    fireEvent.click(button("Verify & turn on")!);
    await screen.findByText(/can only be turned on for an account that signs in with a password/);
    expect(button("Verify & turn on")).toBeNull();
    expect(screen.queryByText("shown-key")).toBeNull();
    expect(button("Set up 2FA")).toBeNull();
  });

  it("a wrong code keeps the same set up open", async () => {
    await startSetup();
    answers.enable = { status: 400, json: { error: { message: "no match" } } };
    fireEvent.click(button("Verify & turn on")!);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("no match"));
    expect(screen.getByText("shown-key")).toBeTruthy();
  });
});

describe("when it is on", () => {
  it.each([
    [true, "Current password", "currentPassword", "password"],
    [false, /Code from your authenticator app/, "code", "text"],
  ] as const)(
    "hasPassword=%s asks for the right proof on both buttons",
    async (hasPassword, label, field, type) => {
      answers.status = on({ hasPassword });
      answers["recovery-codes"] = { status: 400, json: { error: { message: "no" } } };
      answers.disable = { json: { success: true } };
      render(<SecurityPage />);
      const input = (await screen.findByLabelText(label)) as HTMLInputElement;
      expect(input.type).toBe(type);

      fireEvent.click(button("Make new recovery codes")!);
      expect(calls.map((c) => c.path)).toEqual(["status"]);

      fireEvent.change(input, { target: { value: "typed" } });
      fireEvent.click(button("Make new recovery codes")!);
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("no"));
      await waitFor(() => expect(button("Disable 2FA")!.disabled).toBe(false));
      answers.status = off;
      fireEvent.click(button("Disable 2FA")!);
      await screen.findByText("Two-factor authentication is off");
      expect(calls.filter((c) => c.body).map((c) => [c.path, c.body])).toEqual([
        ["recovery-codes", { [field]: "typed" }],
        ["disable", { [field]: "typed" }],
      ]);
    },
  );

  it("new codes are shown with the same panel", async () => {
    answers.status = on({ recoveryCodesLeft: 1 });
    answers["recovery-codes"] = { json: { recoveryCodes: codes } };
    render(<SecurityPage />);
    fireEvent.change(await screen.findByLabelText("Current password"), {
      target: { value: "typed" },
    });
    expect(document.body.textContent).toContain("1 recovery code left");
    fireEvent.click(button("Make new recovery codes")!);
    await screen.findByText("Save your recovery codes");
    expect(shownCodes()).toEqual(codes);
  });

  it.each([["disable", "Disable 2FA"], ["recovery-codes", "Make new recovery codes"]])(
    "a lost reply from %s is reported, and the state is read again",
    async (path, name) => {
      answers.status = on();
      answers[path] = new Error("offline");
      render(<SecurityPage />);
      fireEvent.change(await screen.findByLabelText("Current password"), {
        target: { value: "typed" },
      });
      fireEvent.click(button(name)!);
      await waitFor(() =>
        expect(calls.map((c) => c.path)).toEqual(["status", path, "status"]),
      );
      expect(toast.error).toHaveBeenCalled();
    },
  );
});
