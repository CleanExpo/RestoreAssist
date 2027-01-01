// RA-9235. A PR left "Not reviewed yet" because the reviewer could not run is retried on
// a schedule, a few at a time and oldest first, so a freshly reset allowance is not spent
// in one burst. Only receipts the new workflow wrote as unavailable are retried: a real
// failure, a PASS, a draft or a fork is never touched.
import assert from 'node:assert/strict';
import test from 'node:test';
import { selectRetries } from './retry-lib.mjs';
import { PENDING_PREFIX } from './unavailable-lib.mjs';

const NOW = Date.parse('2026-12-22T00:00:00Z');
const ago = (min) => new Date(NOW - min * 60000).toISOString();
const pr = (n, extra = {}) => ({ number: n, draft: false, head: { sha: `sha${n}`, repo: { full_name: 'o/r' } }, ...extra });
const rec = (state, description, minAgo) => ({ context: 'nexus/release-receipt', state, description, updated_at: ago(minAgo) });
const waiting = (min) => [rec('pending', `${PENDING_PREFIX} Codex usage limit reached. Retries automatically.`, min)];

test('waiting PRs are retried oldest first, at most max per run', () => {
  const prs = [pr(1), pr(2), pr(3), pr(4), pr(5)];
  const st = { sha1: waiting(90), sha2: waiting(300), sha3: waiting(120), sha4: waiting(500), sha5: waiting(200) };
  assert.deepEqual(selectRetries({ repo: 'o/r', prs, statusesByHead: st, now: NOW, minAgeMin: 60, max: 3 }).map((x) => x.number), [4, 2, 5]);
});

test('a receipt waiting less than the minimum age is left alone', () => {
  assert.deepEqual(selectRetries({ repo: 'o/r', prs: [pr(1)], statusesByHead: { sha1: waiting(10) }, now: NOW, minAgeMin: 60, max: 4 }), []);
});

test('real failures, passes, review-running and other pending text are never retried', () => {
  const prs = [pr(1), pr(2), pr(3), pr(4), pr(5)];
  const st = {
    sha1: [rec('failure', 'Codex exited 1', 500)],
    sha2: [rec('success', 'PASS reviewer=cursor review=x', 500)],
    sha3: [rec('pending', 'Codex review running (CI)', 500)],
    sha4: [rec('failure', 'BLOCK: 1 P1', 500)],
    sha5: [],
  };
  assert.deepEqual(selectRetries({ repo: 'o/r', prs, statusesByHead: st, now: NOW, minAgeMin: 60, max: 9 }), []);
});

test('the wording alone is not enough: the state must still be pending', () => {
  const words = `${PENDING_PREFIX} Codex usage limit reached. Retries automatically.`;
  const st = { sha1: [rec('failure', words, 500)], sha2: [rec('success', words, 500)] };
  assert.deepEqual(selectRetries({ repo: 'o/r', prs: [pr(1), pr(2)], statusesByHead: st, now: NOW, minAgeMin: 60, max: 4 }), []);
});

test('only the latest receipt counts (GitHub lists newest first)', () => {
  const st = { sha1: [rec('success', 'PASS reviewer=cursor review=x', 5), ...waiting(500)] };
  assert.deepEqual(selectRetries({ repo: 'o/r', prs: [pr(1)], statusesByHead: st, now: NOW, minAgeMin: 60, max: 4 }), []);
});

test('drafts and fork PRs are never retried', () => {
  const prs = [pr(1, { draft: true }), pr(2, { head: { sha: 'sha2', repo: { full_name: 'fork/r' } } })];
  const st = { sha1: waiting(500), sha2: waiting(500) };
  assert.deepEqual(selectRetries({ repo: 'o/r', prs, statusesByHead: st, now: NOW, minAgeMin: 60, max: 4 }), []);
});
