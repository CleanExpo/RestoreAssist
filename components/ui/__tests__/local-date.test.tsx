// @vitest-environment jsdom
import { act } from "@testing-library/react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, expect, it } from "vitest";
import { LocalDate } from "../local-date";

const before = process.env.TZ;
afterEach(() => {
  if (before === undefined) delete process.env.TZ;
  else process.env.TZ = before;
});

it("says UTC from the server, then shows the reader's own day", async () => {
  process.env.TZ = "Australia/Brisbane";
  const element = <LocalDate at="2026-10-19T22:00:00.000Z" />; // 8 am on the 20th in Brisbane
  const page = document.createElement("div");
  page.innerHTML = renderToString(element);
  expect(page.textContent).toBe("19 Oct 2026 (UTC)");
  const problems: unknown[] = [];
  await act(async () => {
    hydrateRoot(page, element, { onRecoverableError: (error) => problems.push(error) });
  });
  expect(page.textContent).toBe("20 Oct 2026");
  expect(problems).toEqual([]);
});
