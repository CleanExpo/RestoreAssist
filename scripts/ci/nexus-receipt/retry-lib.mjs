/**
 * RA-9235. Decides which PRs to re-run the receipt for after the reviewer was unavailable.
 * Pure: the scheduled workflow (nexus-receipt-retry.yml) supplies the data and does the
 * re-runs through ./retry.mjs. See ./retry.test.mjs for the rules.
 */
import { CONTEXT, PENDING_PREFIX } from './unavailable-lib.mjs';

export function selectRetries({ repo, prs, statusesByHead, now, minAgeMin, max }) {
  const picked = [];
  for (const p of prs ?? []) {
    if (!p || p.draft || p.head?.repo?.full_name !== repo) continue;
    const latest = (statusesByHead?.[p.head.sha] ?? []).find((s) => s && s.context === CONTEXT);
    if (!latest || latest.state !== 'pending' || !String(latest.description ?? '').startsWith(PENDING_PREFIX)) continue;
    const age = (now - Date.parse(latest.updated_at)) / 60000;
    if (!(age >= minAgeMin)) continue;
    picked.push({ number: p.number, sha: p.head.sha, age });
  }
  return picked.sort((a, b) => b.age - a.age).slice(0, Math.max(0, max));
}
