# RestoreAssist full journey audit, round 2: summary, 22/12/2026

**0 of 10 journeys are LIVE AND PROVEN. RestoreAssist is not signed off.** The baseline was also 0 of 10.

Sign-off gate: `signoff_gate.py exit 1` (not proven).

**The owner journeys did not run.** There is no RestoreAssist owner log-in in 1Password, so nothing was tested after sign-in.

## What was tested

- The live site at commit `11f87891`, on desktop, tablet and phone, by Claude only. Cursor's independent run is queued.
- 19 checks a signed-out person can do: 15 pass, 4 fail.

**Working:** pricing to sign-up, sign-up and password reset when details are wrong or the server cannot be reached, every
public page and link, the Google button, made-up client links, and the lock on owner pages and their data.

**Failing:**

- The trial promises 50 report credits. The founder ruling is 10. (UNI-4179)
- There is no New Zealand option on pricing or sign-up. (UNI-4180)
- The sales assistant, Margot, shows on the invoice page a client sees. (UNI-4181)
- Small accessibility faults on the public pages. (RA-8586, UNI-4245, UNI-4246)

## Defects

16 known: 15 open (5 P1, 5 P2, 5 P3), 1 fixed. Three are new this round, and one had an older ticket (RA-8586):

- **UNI-4244 (P2):** if an account is created but the automatic log-in fails, the page says "An error occurred. Please try
  again." The person is told sign-up failed when it worked. Shown on the live page with a pretend server answer.
- **UNI-4245 (P3):** the two pricing tables cannot be scrolled with a keyboard on tablet and phone.
- **UNI-4246 (P3):** the trial line on sign-up is slightly too faint.

The live site still names S500:2021 on at least six public pages, so D-06 stays open. The other older defects were not
re-tested, and are carried forward as open.

## What needs Phill

Which login is the RestoreAssist owner test account? Add it to 1Password as `RestoreAssist audit owner`.

Technician and client steps are BLOCKED-EXTERNAL: not authorised by Phill (owner only, 21/12).

## Biggest remaining risk

This audit has not shown that a customer can sign up, do a job, send an invoice and get paid on the live site. Paying from the
job link (#2902) went live today and is untested here.
