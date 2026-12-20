/**
 * RA-9235. Tells "the reviewer could not run" apart from "the PR failed review".
 *
 * From 17/12/2026 the Codex login used by CI hit its usage limit. Every receipt run after
 * that exited within three seconds and posted failure|Codex exited 1, so 35 draft PRs
 * carried a red receipt that no review had produced, and nothing retried them.
 *
 * Three decisions live here, each with fixed wording and nothing copied from the log:
 *
 *   skipReason({draft, statuses})  no review is spent on a draft (it runs when the PR is
 *                                  marked ready) or on a head whose latest receipt is
 *                                  already success (a PASS is never re-reviewed or
 *                                  downgraded).
 *   classify(logText)              'usage-limit' | 'login' | null
 *   decideUnavailable({log, verdictWritten})
 *                                  'pending|Not reviewed yet: ...' only when the reviewer
 *                                  was refused AND wrote no verdict; otherwise ''. An
 *                                  unexplained crash stays a failure, decided by
 *                                  verdict.mjs exactly as before.
 *
 * Fail-closed is kept: pending is not success, so nothing can merge on it. The worst a
 * PR can do by planting "usage limit" in text Codex prints is turn a failure into a
 * pending, which still blocks the merge.
 *
 * CLI: ./unavailable.mjs (always runs main, RA-7785).
 *   node unavailable.mjs classify <codex.log> <verdict.json>   prints the line or nothing
 *   node unavailable.mjs skip <draft:true|false> <statuses.json> prints a reason or nothing
 */
import { existsSync, readFileSync, statSync } from 'node:fs';

export const CONTEXT = 'nexus/release-receipt';
export const PENDING_PREFIX = 'Not reviewed yet:';

const USAGE = /usage[ _-]?limit|rate[ _-]?limit|\b429\b|too many requests|quota/i;
const LOGIN = /\b401\b|unauthori[sz]ed|refresh token|invalid_grant|log in again|login again|token (?:has )?expired|could not be refreshed/i;

export function classify(logText) {
  const t = String(logText ?? '');
  if (USAGE.test(t)) return 'usage-limit';
  if (LOGIN.test(t)) return 'login';
  return null;
}

const WORDING = {
  'usage-limit': 'Codex usage limit reached.',
  login: 'Codex login needs renewing.',
};

export function decideUnavailable({ log, verdictWritten }) {
  if (verdictWritten) return '';
  const kind = classify(log);
  if (!kind) return '';
  return `pending|${PENDING_PREFIX} ${WORDING[kind]} Retries automatically.`;
}

/** GitHub lists a commit's statuses newest first; only the latest receipt counts. */
export function alreadyPassed(statuses) {
  const latest = (statuses ?? []).find((s) => s && s.context === CONTEXT);
  return Boolean(latest && latest.state === 'success' && /^PASS\b/.test(latest.description ?? ''));
}

export function skipReason({ draft, statuses }) {
  if (draft) return 'Draft: no review spent. It runs when the PR is marked ready.';
  if (alreadyPassed(statuses)) return 'This commit already has a PASS receipt; it is kept.';
  return '';
}

function readText(path) {
  try { return existsSync(path) ? readFileSync(path, 'utf8') : ''; } catch { return ''; }
}

export function main(argv) {
  const [cmd, a, b] = argv;
  if (cmd === 'classify') {
    let written = false;
    try { written = existsSync(b) && statSync(b).size > 0; } catch { written = false; }
    const line = decideUnavailable({ log: readText(a), verdictWritten: written });
    if (line) process.stdout.write(`${line}\n`);
    return 0;
  }
  if (cmd === 'skip') {
    let statuses = [];
    try { statuses = JSON.parse(readText(b) || '[]'); } catch { statuses = []; }
    const reason = skipReason({ draft: a === 'true', statuses });
    if (reason) process.stdout.write(`${reason}\n`);
    return 0;
  }
  process.stderr.write('usage: unavailable.mjs classify <log> <verdict> | skip <draft> <statuses.json>\n');
  return 2;
}
