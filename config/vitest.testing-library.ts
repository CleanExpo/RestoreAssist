/**
 * RA-9098: one wait limit for every Testing Library query in the suite.
 *
 * findBy* and waitFor give up after 1 s by default. Our component tests stub
 * fetch with in-memory fakes that answer at once, so nothing real is waiting:
 * the only thing that can push a wait past 1 s is a slow, shared CI runner,
 * and then an unrelated pull request goes red (LeadBoard.test.tsx failed on
 * two different tests in two runs of the same commit). 10 s absorbs that and
 * stays well inside the 20 s testTimeout in vitest.config.js, so a genuinely
 * missing element still fails, with Testing Library's own message.
 *
 * Set here, once, rather than as { timeout } on each query: a per-call value
 * only protects the calls someone remembered to change.
 * tests/unit/testing-library-wait-limit.test.ts fails if this is removed.
 */
import { configure } from "@testing-library/dom";

configure({ asyncUtilTimeout: 10_000 });
