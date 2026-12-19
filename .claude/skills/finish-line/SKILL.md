---
name: finish-line
description: "Work the frozen RestoreAssist launch list one ticket at a time and stop at a pull request. Run only when Phill types /finish-line."
argument-hint: "[status | next | RA-1234]"
disable-model-invocation: true
---

# /finish-line

The launch list is frozen. This command works that list and nothing else, one ticket at a
time, and every piece of work ends at a draft pull request that Phill merges.

Finish line B (Phill, 11/12/2026): DRC's full job flow. A paying business can sign up, pay,
run the ten-step job, send a report and be billed correctly, and no business can see another
business's data.

## The list

The list is every RestoreAssist ticket in Linear carrying the label `launch-blocker`. Read it
fresh each run with the Linear tools (`list_issues`, label `launch-blocker`, every page until
`hasNextPage` is false). Never work from a remembered list or from this file.

Only Phill adds or removes `launch-blocker`. This command must never add or remove the label,
never change a ticket's status, priority or assignee, and never open a new ticket to stand in
for one on the list. If work turns up something that looks like a launch blocker, say so in
the report and leave the decision to Phill.

## Hard rules

- Never merge. Merging to main puts the change live for customers; that is Phill's button.
- Never change a ticket's status. Comments are allowed only to link a pull request or record
  evidence.
- Never add or remove the `launch-blocker` label, and never widen the list.
- Follow `.claude/RULES.md` in full. Rules 29 to 33 (owner-gated actions) override anything
  here.
- Owner-gated work is queued for Phill, never done: production database changes, secrets and
  credentials, Stripe or any live payment setting, spending money, deleting data, client or
  legal wording, and anything a ticket marks as waiting on Phill or a client.
- Build only in a fresh git worktree from `origin/main`, never in the main checkout.
- Push only through the `pr-release-gate` skill: local checks, CI mirror, an independent
  review bound to the exact commit, then a draft pull request. Never `--no-verify`, never
  force push.
- Plain English, Australian spelling, no emoji.

## /finish-line status

For each ticket on the list:

1. Read its Linear state and any linked pull requests.
2. Search `origin/main` for commits that name it: `git fetch origin` then
   `git log origin/main --oneline --grep "<ticket id>"`. This only finds commits that carry
   the ticket number; a fix merged under another number will not show.
3. Put it in one bucket:
   - **Merged, waiting on a live check**: the fix is on main; it still needs a signed-in check
     on the live site before anyone calls it done.
   - **To build**: no fix on main and nothing owner-gated in the way.
   - **Waiting on Phill**: owner-gated, or blocked on a decision, a document or a client.
   - **In review**: an open pull request exists; name it and say whether its checks are green.

Report as one short table per bucket, then one line: how many tickets are left to build, how
many live checks are waiting, and how many items only Phill can move.

## /finish-line next  or  /finish-line RA-1234

`next` picks the highest-priority ticket in the "To build" bucket (Urgent first, then oldest).
A ticket id picks that ticket, which must be on the list; if it is not, stop and say so.

1. **Check main first.** Run the status check for this one ticket and read the code it names
   on `origin/main`. If the fix is already there, report "already on main, needs a live
   check", link the commit, and stop. Do not rebuild merged work.
2. **Check the gate.** If any part of the ticket is owner-gated, build only the part that is
   not, or stop and add it to the "Waiting on Phill" queue with the exact decision needed.
3. **Build.** Create a worktree from `origin/main` on a branch named
   `fix/<ticket-id>-<short-desc>`. Write a failing test that shows the fault, then fix it,
   then watch the test pass. Keep the change to what the ticket asks.
4. **Check locally.** Run the repo's own checks (type-check, lint, tests, and the CI guard set
   described in the `ci-quality-parity` skill). A check that could not run is reported as not
   run, never as passed.
5. **Stop at a draft pull request** through `pr-release-gate`. Link the pull request on the
   ticket with a comment. Do not change the ticket's status.
6. **Report** (below), then stop. One ticket per run.

## Report format

Lead with the outcome in one sentence, then:

- **What changed**: the ticket, what a user will notice, and the pull request link.
- **What proves it**: the test that failed before and passes now, the local checks, and the
  GitHub result on the exact commit (or "not yet run").
- **Waiting on Phill**: each item with the one decision or action needed, and why only he can
  do it.

Commands, file paths and commit ids go underneath as the record, not in the headline.
