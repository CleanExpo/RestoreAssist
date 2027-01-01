// RA-9235. "The reviewer could not run" must never read as "the PR failed review".
// From 17/12/2026 the Codex login used by CI hit its usage limit; every receipt run after
// that posted failure|Codex exited 1 within three seconds, and 35 draft PRs carried a red
// receipt that no review had produced. These tests pin when an unavailable reviewer is
// reported as pending (not reviewed yet) and when a run must still fail closed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { classify, decideUnavailable, PENDING_PREFIX, alreadyPassed, skipReason } from './unavailable-lib.mjs';

const CLI = fileURLToPath(new URL('./unavailable.mjs', import.meta.url));

test('a usage limit in the Codex log is classified as usage-limit', () => {
  for (const line of [
    "ERROR: You've hit your usage limit. Upgrade to Pro or try again at 9:41 AM.",
    'stream error: 429 Too Many Requests',
    'rate limit exceeded, retry after 3600s',
    'usage_limit_reached',
  ]) assert.equal(classify(line), 'usage-limit', line);
});

test('an expired or refused login is classified as login', () => {
  for (const line of [
    'Error: 401 Unauthorized',
    'refresh token was already used; please log in again',
    'invalid_grant: token expired',
    'Your access token could not be refreshed',
  ]) assert.equal(classify(line), 'login', line);
});

test('anything else is not an unavailable reviewer', () => {
  for (const line of ['', 'panic: index out of range', 'sandbox preflight failed', 'Codex exited 1'])
    assert.equal(classify(line), null, JSON.stringify(line));
});

test('unavailable becomes pending only when no verdict was written', () => {
  assert.equal(decideUnavailable({ log: '429 Too Many Requests', verdictWritten: false }),
    `pending|${PENDING_PREFIX} Codex usage limit reached. Retries automatically.`);
  assert.equal(decideUnavailable({ log: '401 Unauthorized', verdictWritten: false }),
    `pending|${PENDING_PREFIX} Codex login needs renewing. Retries automatically.`);
  // A review that wrote a verdict ran: its result stands, whatever the log says.
  assert.equal(decideUnavailable({ log: '429 Too Many Requests', verdictWritten: true }), '');
  // An unexplained crash stays a failure (fail-closed, decided by verdict.mjs).
  assert.equal(decideUnavailable({ log: 'segfault', verdictWritten: false }), '');
});

test('pending is never success: the description cannot start with PASS', () => {
  const line = decideUnavailable({ log: 'usage limit', verdictWritten: false });
  assert.ok(line.startsWith('pending|'));
  assert.ok(!/^success\|/.test(line) && !/\|PASS/.test(line));
});

test('the status text is fixed wording: nothing from the log reaches it', () => {
  const log = '429 usage limit SECRET-TOKEN-abc123 <script>';
  const line = decideUnavailable({ log, verdictWritten: false });
  assert.ok(!line.includes('SECRET') && !line.includes('<script>'));
});

test('an existing PASS on the exact head is kept, never re-reviewed or downgraded', () => {
  const ok = { state: 'success', context: 'nexus/release-receipt', description: 'PASS reviewer=cursor review=abc' };
  assert.equal(alreadyPassed([ok]), true);
  // GitHub lists statuses newest first: only the latest receipt counts.
  assert.equal(alreadyPassed([{ ...ok, state: 'failure', description: 'Codex exited 1' }, ok]), false);
  assert.equal(alreadyPassed([{ ...ok, context: 'other' }]), false);
  assert.equal(alreadyPassed([]), false);
  // A PASS description alone is not a pass: the state must be success too.
  assert.equal(alreadyPassed([{ ...ok, state: 'pending' }]), false);
  assert.equal(alreadyPassed([{ ...ok, state: 'failure' }]), false);
});

test('drafts and already-passed heads spend no review; everything else is reviewed', () => {
  assert.match(skipReason({ draft: true, statuses: [] }), /draft/i);
  assert.match(skipReason({ draft: false, statuses: [{ state: 'success', context: 'nexus/release-receipt', description: 'PASS reviewer=cursor review=x' }] }), /already/i);
  assert.equal(skipReason({ draft: false, statuses: [] }), '');
  assert.equal(skipReason({ draft: false, statuses: [{ state: 'failure', context: 'nexus/release-receipt', description: 'Codex exited 1' }] }), '');
});

test('CLI: prints the pending line for an unavailable reviewer, nothing otherwise', () => {
  const dir = mkdtempSync(join(tmpdir(), 'unavail-'));
  const log = join(dir, 'codex.log'); writeFileSync(log, "You've hit your usage limit");
  const verdict = join(dir, 'verdict.json');
  const r1 = spawnSync(process.execPath, [CLI, 'classify', log, verdict], { encoding: 'utf8' });
  assert.equal(r1.status, 0);
  assert.equal(r1.stdout.trim(), `pending|${PENDING_PREFIX} Codex usage limit reached. Retries automatically.`);
  writeFileSync(verdict, '{"verdict":"PASS"}');
  const r2 = spawnSync(process.execPath, [CLI, 'classify', log, verdict], { encoding: 'utf8' });
  assert.equal(r2.status, 0); assert.equal(r2.stdout, '');
  const r3 = spawnSync(process.execPath, [CLI, 'classify', join(dir, 'missing.log'), join(dir, 'none.json')], { encoding: 'utf8' });
  assert.equal(r3.status, 0); assert.equal(r3.stdout, '');
});
