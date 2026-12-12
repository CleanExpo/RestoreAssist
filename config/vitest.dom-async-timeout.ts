// RA-9098: Testing Library waits at most 1000 ms for anything a test finds
// asynchronously (findBy*, waitFor). A loaded GitHub runner can take longer than
// that to resolve a mocked fetch, so whichever test happened to be slowest failed:
// on 12/12/2026 two different LeadBoard tests failed on two attempts of the same
// run, on a branch that changed no code.
//
// This is the same cliff vitest.config.js already raised for whole tests ("Default
// 5s is a flakiness cliff", RA-7444). It is set here once, for every jsdom test,
// instead of one number per call. The wait ends the moment the thing appears, so a
// healthy test is no slower; only a test that would have failed now has time to pass.
// It stays well under testTimeout (20 s), so a real hang still fails on time.
import { beforeAll } from "vitest";

export const DOM_ASYNC_TIMEOUT_MS = 10_000;

// Setup files run inside each test file's own environment, so `document` exists
// exactly when the test is a jsdom test. Node-environment suites skip React entirely.
beforeAll(async () => {
  if (typeof document === "undefined") return;
  const { configure } = await import("@testing-library/react");
  configure({ asyncUtilTimeout: DOM_ASYNC_TIMEOUT_MS });
});
