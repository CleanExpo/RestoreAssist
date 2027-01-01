#!/usr/bin/env node
/**
 * CLI for the scheduled receipt retry (RA-9235). Always runs (RA-7785). Uses the `gh` CLI
 * with the workflow's token: reads open PRs and their receipt statuses, and re-runs the
 * latest receipt run for at most MAX heads that waited longer than MIN_AGE_MINUTES.
 * Runs nothing from any PR: a re-run executes the workflow file the original run used.
 */
import { execFileSync } from 'node:child_process';
import { selectRetries } from './retry-lib.mjs';

const repo = process.env.GITHUB_REPOSITORY;
const max = Number(process.env.MAX ?? 4);
const minAgeMin = Number(process.env.MIN_AGE_MINUTES ?? 60);
const gh = (...args) => JSON.parse(execFileSync('gh', ['api', ...args], { encoding: 'utf8', maxBuffer: 64 << 20 }));

const prs = gh('--paginate', '--slurp', `repos/${repo}/pulls?state=open&per_page=100`).flat();
const statusesByHead = {};
for (const p of prs) {
  if (p.draft || p.head?.repo?.full_name !== repo) continue;
  statusesByHead[p.head.sha] = gh(`repos/${repo}/commits/${p.head.sha}/statuses?per_page=100`);
}
const picks = selectRetries({ repo, prs, statusesByHead, now: Date.now(), minAgeMin, max });
console.log(`receipt retry: ${picks.length} of ${prs.length} open PRs picked (max ${max}, waiting >= ${minAgeMin} min)`);
let failed = 0;
for (const p of picks) {
  const runs = gh(`repos/${repo}/actions/workflows/nexus-release-receipt.yml/runs?head_sha=${p.sha}&per_page=1`).workflow_runs ?? [];
  if (!runs.length) { console.log(`#${p.number}: no receipt run found for its head; skipped`); continue; }
  try {
    execFileSync('gh', ['api', '-X', 'POST', `repos/${repo}/actions/runs/${runs[0].id}/rerun`], { stdio: 'pipe' });
    console.log(`#${p.number}: receipt re-run started (waited ${Math.round(p.age)} min)`);
  } catch (e) {
    failed += 1;
    console.log(`#${p.number}: could not re-run (${String(e.stderr ?? e.message).split('\n')[0].slice(0, 160)})`);
  }
}
process.exit(failed ? 1 : 0);
