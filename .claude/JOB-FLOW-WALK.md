# Job-flow walk rule

Founder ruling, Phill McGurk, 06/12/2026 (Linear RA-8945). **This file is the one owner of
the rule.** `CLAUDE.md`, `.claude/TESTING.md` and `.claude/RULES.md` link here and do not
repeat it. A planner reads it to write the ticket's finish line; a builder reads it before
saying the ticket is done.

## Why

RA-8066 passed 26 tests and four review rounds, merged and went live. Yet no role could raise
the invoice on a new job: the tests wrote the approved estimate straight into the database,
and no screen could produce it (decision RA-8809). A test that plants its own starting data
cannot notice that nobody can reach that data. Only a person doing the step, on screens,
starting from what the earlier steps really made, can.

## The ten steps

The reference for "the job works" is the trial business's ten-step job flow. Linear **RA-8485**
holds the full map and wins if this list ever differs. The gap tickets RA-8494 to RA-8507 are
children of RA-8485; each covers part of one or more steps (the map from steps to tickets is
RA-8485's, not repeated here).

| # | Step |
| --- | --- |
| 1 | Roles: the office sees costs and quotes, a technician sees scope only; each person has their own login |
| 2 | The office logs a job (address, claim, client type, job number, notes) |
| 3 | The office books the inspection, with time-stamped notes, and allocates a technician |
| 4 | The technician on site: authority form, arrival, front photo, who was met, room by room |
| 5 | Contents inventory with disposition, and the spreadsheet export |
| 6 | Consumables, disposal form, receipt photos, time on site, completion notice |
| 7 | The office reviews and builds the report (edit notes, AI reword, choose what shows) |
| 8 | Quote and invoice (hidden from technicians, sent with the report) |
| 9 | Re-attendance: booking with notes the technician sees, daily readings, equipment, completion |
| 10 | Close-out: works complete, invoice unpaid, mark paid to archive |

Roles in a walk: the **office** (business owner, or a manager), the **technician** (role
USER), and the **client** where a step has a portal screen.

## Which tickets

A ticket is a job-flow ticket if it changes what a role can see or do on one of the ten
steps: a screen, a route a screen calls, a permission, or the data a step writes or reads.
Internal tooling, CI, docs and a refactor that changes nothing a role sees are not.

How to judge it:

1. **When a ticket changes what the product does, the planner writes one line in it:
   `Job-flow steps: <numbers>` or `Job-flow steps: none`.** That line is the tag. It makes
   the decision visible; a ticket that changes behaviour without it is not planned yet.
2. **The Linear tag helps but is not enough.** Any descendant of RA-8485 at any depth, or any
   ticket that names RA-8485 or RA-8494 to RA-8507, starts as a job-flow ticket (the planner
   may write `Job-flow steps: none` with the reason). Checked on
   06/12/2026: it misses real ones. RA-8066 (invoice on a technician's job), RA-8533
   (contents form) and RA-8602 (technician sees prices) have no parent, and grandchildren
   such as RA-8515 and RA-8537 sit one level below the slice tickets. Judge by the first
   paragraph of this section, not by the parent link.
3. **If unsure, it counts.** The walk costs less than another RA-8066.
4. The reviewer checks the line against the diff. A diff that touches a step the line leaves
   out is a finding.

Every other ticket keeps today's rule: type-check, lint, affected tests, GitHub checks on the
exact head, release receipt and review. Nothing here relaxes any of them.

## The finish line

Write this into the ticket (name the role and the step):

> **Done when** the *office / technician / client* has done step *N* on the built branch's
> real screens, starting from the earlier steps' real output, with no
> starting data written straight into the database by a test, and one recorded walk is
> attached to the pull request.

What each part means:

- **Built branch**: the branch's own code, running on a local server with a local database.
  Not `main`, not production, not a test double.
- **Named role, real screens**: sign in as that role's own account and do the step by clicking
  and typing. A call straight to a route, or a test helper that stands in for a screen, does
  not count as the step. A helper that mints a session may stand in for the sign-in screen
  only; it must never create the data the step starts from.
- **Earlier steps' real output**: the job, estimate, booking or form that step needs was made
  by an earlier step, through its screen, by the role allowed to make it. If no role can make
  it, **that is the finding**: the ticket is not done, and the missing earlier step gets its
  own ticket (this is exactly RA-8809). Planting the row to get past it is recorded as
  `BYPASS` and does not count.
- **Tests stay.** Route and unit tests may still seed data; they prove the code, the walk
  proves the product can be used. Neither replaces the other.
- Reading the database afterwards to check what the screens saved is fine.

## The recorded walk

One run, start to end, by the named role. It is recorded with the repository's existing
walkthrough recorder, `e2e/walkthrough/recorder.ts`: each step is wrapped in `step()` and
writes one line to `results.jsonl` with a screenshot, the requests it made, any console
errors and bad responses. The base server and every write must be local: the recorder
refuses a non-local base URL and any non-local write, while external reads (fonts, CDN
files) may occur. Do not write a second recorder.

**How to run one.** Add the ticket's walk as one more spec beside the others in
`e2e/walkthrough/`, and one project line for it in `walkthrough.config.ts` (the config only
runs the specs its projects name). Run it with
`npx playwright test -c e2e/walkthrough/walkthrough.config.ts --project=<name>` against a
local server running the built branch, with a local `DATABASE_URL`. Set `WALKTHROUGH_DIR` to
a folder that exists on the machine doing the walk: its default is on an external volume.

**The walk database (RA-8946).** The local database is a throwaway one, built and migrated
by the launcher in [`.claude/TESTING.md`](TESTING.md#local-walk-database-ra-8946). It is the
only migration the Supabase write gate permits. Start from an empty, freshly migrated
database: the earlier steps' output is made on screens during the walk, never seeded.

**Do not copy the starting-data shortcuts of the existing journeys.** `owner.spec.ts` and
the others write entitlements and tokens to the local database (they record that as
`BYPASS`). They are the pattern this rule bans for the data a step starts from.

**What counts as a pass:** every step of the walk is `PASS`; none is `FAIL`, `UNMEASURED` or
`BYPASS`; no step line shows a console error or a bad response; every write in the file went
to the local server.

**What goes in the pull request body:** the head SHA the walk ran on, the role, a short table
(step, screen address, outcome), and where the run folder is kept. The run folder and its
screenshots are not committed.

**When:** on the final head, before the release receipt is issued. A later commit that changes
code the walk used means re-walking the changed step and every step after it.

`visual_handoff.py` (release gate) is **not** the walk. It opens public pages unsigned and
cannot sign in, click or type. Use it only for the 390 and 1440 pixel look at a public page
the ticket changed.

## Known limits (named, not hidden)

- **No single-ticket walk has been run this way yet.** The recorder and config are real and
  used by the three existing journeys; the "how to run one" step above has not been tried on
  a one-step walk. The first job-flow ticket proves it. If it does not work as written, that
  ticket's builder says so in the pull request and RA-8946 carries the fix.
- `e2e/walkthrough/verify.mjs` checks the fixed 39-step plan in `steps.json`. It cannot yet
  check a ticket's own walk, so a reviewer reads the ticket's `results.jsonl` against the
  pass rule above.
- The release gate does not check for the walk. The pull request body and the reviewer do.
- The last two are tracked on RA-8946 (Phill decides, the builder lane builds) until a ticket
  walk can be checked by a script.
