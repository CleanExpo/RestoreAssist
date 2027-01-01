# Questions for Phill, 14/12/2026

Decisions that are Phill's to make, from the platform audit
(`docs/audits/2026-12-14-platform-audit.md`) and the market strategy
(`docs/research/2026-12-14-market-strategy.md`). Pricing comes first, as asked.

Each question gives today's state with its source in the code, the options, a recommendation
and what the answer unblocks. Nothing here has been changed in code.

---

## Part A: Pricing

### What we charge today (read from the code)

| Item | Today | Source |
| --- | --- | --- |
| Monthly Plan | **A$99/month, GST-inclusive**, 50 inspection reports a month, +10 in the first month | `lib/pricing.ts` |
| Free trial | 15 days, 50 report credits, unlimited Quick Fill during the trial, no card | `lib/pricing.ts` |
| Founding customers | Promised the base plan free for 60 days, then $99/month (your decision, 02/10/2026) | `app/api/create-checkout-session/route.ts:380` |
| Report packs | 8 for A$20 (A$2.50 each), 25 for A$50 (A$2.00), 60 for A$100 (A$1.67). The plan itself works out at A$1.98 a report. | `lib/pricing.ts` |
| Add-ons | Nine, **each A$11/month**: Floor Plan Underlay, Online Bookkeeping Connection, Migrate from Ascora, Payments Collection, Restoration Pulse Client Comms, ElevenLabs Voice, Field Technician Seat (**per seat**), Client Education Library, Margot AI Co-pilot | `lib/billing/*-addon.ts` |
| AI | Every customer, trial and paid, must bring their own AI key. Without one, report generation is refused. | `components/pricing/TierComparison.tsx:46-50`, RA-6932 |
| Volume | The pricing page's volume picker stops at 500 reports a month and says "talk to us"; no volume price exists | `components/pricing/VolumePicker.tsx:38` |
| NZ | Charged in **AUD**. Prices are GST-inclusive and Stripe Tax applies NZ GST at 15%, so an NZ customer pays the same A$99 and we keep less than from an AU customer. | `app/api/create-checkout-session/route.ts:352-356` |
| Annual plan | None | `lib/pricing.ts` |
| Lifetime | A$22 one-time, shown only to your own email address. Looks like a test path. | `lib/lifetime-pricing.ts` |

**Market reference:** Encircle sells flat plans with **unlimited users**, at about
US$270–650 a month, with custom pricing above 600 jobs a year (Capterra, TrustRadius, FitGap;
figures vary by listing). Loop Logics, Cotality and Ascora are quote-based or enterprise.

### Data we need from you first

We have no production access, so these numbers have to come from Stripe or the database:

1. How many paying customers, and how many on the founding trial?
2. Reports per customer per month: median and top 10%.
3. How many customers buy report packs, and which pack?
4. Attach rate for each of the nine add-ons, especially technician seats.
5. Trial-to-paid conversion, and how many trials stop at the "bring your own AI key" step.
6. Monthly churn, and the reasons given when customers cancel.
7. How many NZ customers.

### The pricing questions

**Q1. What do we charge for: reports, jobs, or the business?**
- Today: reports (50 a month, then packs).
- Options:
  - (a) keep reports;
  - (b) jobs per month;
  - (c) per business, in tiers by jobs per month, with unlimited users.
- **Recommendation: (c).** A report is our output; a job closed and paid is the customer's
  value. Unlimited users matches Encircle and stops teams sharing one login, which also breaks
  the audit trail of who did what.
- Unblocks: the pricing page, checkout and the report-credit system.

**Q2. If tiers, what are they and what goes in each?**
- A starting shape, for you to price:
  - **Solo:** one owner-operator.
  - **Crew:** an office and a few technicians.
  - **Panel:** insurer-panel contractors, adding insurer intake, KPI reporting and priority
    support once those exist.
- We propose no figures until the data above is in. Should A$99 stay as the entry price?

**Q3. Do we keep "bring your own AI key"?**
- Today: no report without the customer's own key, trial included. Most restorers do not
  have one and do not know how to get one.
- Options:
  - (a) keep it;
  - (b) include AI in the plan with a fair-use allowance, keeping their own key as an option
    for heavy users;
  - (c) include AI in the higher tiers only.
- **Recommendation: (b) or (c).** It is likely the biggest drop-off in the trial, and the
  data point Q5 will show it.
- Cost to check: our AI spend per report at current usage.

**Q4. Should the nine A$11 add-ons become tier features?**
- Nine separate A$11 subscriptions are hard to buy. They also make the true monthly price
  unclear, which the pricing code already works to disclose honestly.
- **Recommendation:**
  - fold most into tiers;
  - keep usage-based items (voice, extra seats in Solo) as add-ons;
  - retire add-ons that nobody buys (see Q4 in the data list).

**Q5. Technician seats at A$11 each: keep or drop?**
- This is the only per-seat charge. Under Q1(c) it would go, or survive only in Solo.

**Q6. Report packs: is the pricing intended?**
- Packs of 8 and 25 cost more per report than the plan (A$2.50 and A$2.00 against A$1.98).
  The 60-pack costs less (A$1.67).
- Is that intended (top-ups at a premium, bulk at a discount), or should all packs sit at
  or below the plan rate? Under job tiers, do packs remain?

**Q7. New Zealand: price in NZD?**
- Today an NZ customer pays A$99 in AUD, with 15% NZ GST taken from it.
- Options:
  - (a) keep it;
  - (b) a set NZD price with GST added on top;
  - (c) a set NZD price, GST-inclusive, set so the net matches Australia.
- **Recommendation: (c)**, and only once the NZ WHS rules exist (strategy §3.6).

**Q8. An annual plan?**
- None exists today. A common shape is two months free for paying yearly. It helps cash flow
  and lowers churn.

**Q9. Volume above 500 reports a month?**
- The page says "talk to us", but there is no price or process behind it. Who answers, and
  at what price? Under Q1(c) this becomes the top tier.

**Q10. Catastrophe surge pricing?**
- 2025: 294,000 weather claims, 255,000 of them in Queensland, concentrated in a few events.
- Should there be a temporary per-job capacity option during declared catastrophes, so a
  contractor does not have to move up a tier for one month?

**Q11. Existing and founding customers when prices change?**
- How long are they kept on today's price, and is the founding customers' 60-day promise
  honoured unchanged?
- **Recommendation:** keep current payers on their price for at least 12 months.

**Q12. The A$22 lifetime option: remove it?**
- It is visible only to your email and does not fit a product with running AI and storage
  costs. Is it a test we can delete?

**Q13. The pricing page names "IICRC S500:2021".**
- The Monthly Plan features list (`lib/pricing.ts`) says "Reports structured on IICRC
  S500:2021 sections".
- Your 14/12/2026 ruling retires 2021, but RA-8844 keeps the IICRC name off customer
  surfaces until you rule. Should the line:
  - (a) be removed;
  - (b) become "AS-IICRC S500:2025"; or
  - (c) be reworded without the standard's name?

---

## Part B: Product decisions

**Q14. Can the assigned technician sign off a job, and generate its scope?**
- Today both are owner-only by your D-028 guard. Sign-off counts as "lifecycle"; scope
  generation because it spends the owner's AI key.
- An attempt to open them up was reverted on 14/12/2026 for that reason.
- Options:
  - (a) keep as is, and the office signs;
  - (b) the technician signs off, scope stays with the office;
  - (c) both.
- Unblocks: job-flow step 4, and an accurate record of who signed.

**Q15. When a team member is removed, what happens to their open jobs?**
- Today they lose access (correct), but their open jobs stay assigned to someone who can no longer open them, until
  the office notices. The office still sees the jobs.
- Options:
  - (a) unassign them automatically;
  - (b) require a new assignee before removal;
  - (c) offer a choice at removal.
- **Recommendation: (c)**, defaulting to the person removing them.

**Q16. Decision D-034: one job record?**
- "Make a Report" (`Report`) and "My Jobs" (`Inspection`) are two separate job records, each
  with its own 5,000-line intake form.
- Approve: the job is the `Inspection`; a report is an output of it; there is one store for
  each kind of evidence.
- This is the foundation for the panel-ready promise, equipment billing and stalled-drying
  alerts.

**Q17. Recurring invoices: build or remove?**
- The feature can be set up but no invoice is ever generated. Customers may believe it works.

**Q18. Push notifications on job assignment?**
- Device tokens are stored but never used, so no push is sent.
- Which provider and account, and who holds the Apple and Google credentials?

**Q19. An Accounts role?**
- Today there are three roles: technician, manager and admin.
- An accounts role would see money but not make field writes, which matches how restoration
  offices are staffed.

---

## Part C: Owner-gated actions waiting on you

**Q20. Push the local commits to production?**
- 30 commits on local `main`, none pushed.
- Pushing to `main` deploys to production in about 16 minutes.
- What the commits contain:
  - the floor plan builder from a typed room list;
  - invoices headed by the business and its ABN;
  - per-business invoice numbers, and credit notes that no longer fail for a second business;
  - the Xero webhook fix;
  - the production guard on the test login routes;
  - the asbestos gate fix for unknown build years;
  - the floor-plan upload size cap;
  - the audit, the market strategy and this document.
- A behaviour change to know first: a business's next invoice number starts above the
  highest number any of its members used this year. A business whose manager had their own
  sequence will see its numbers jump once.

**Q21. The credit-note numbering migration?**
- Credit notes now work for every business, but a business's numbers can have gaps, because
  the number must be unique across the whole database.
- The real fix is a migration that makes it unique per business. Production migrations are
  yours to approve (RULES 29).

**Q22. Merge your `ra-ops-safety` branch?**
- It adds error capture, a health watch and a data breach plan. It merges cleanly onto
  today's `main`.

**Q23. The standard edition in AI prompts.**
- `lib/ai/constants.ts:65` tells the AI "S500:2021", and that output reaches customers.
- Changing it to 2025 touches customer-visible text, so it waits on RA-8844 (as Q13).

**Q24. Security certification.**
- Do we start ISO 27001 (Loop Logics claims it) or SOC 2 readiness, and with what budget?
  Insurers ask suppliers this before features.

---

## Part D: Strategy

**Q25.** Do you agree to position RestoreAssist as "the system that keeps a restorer on
insurer panels" rather than an AI report writer (strategy §2)?

**Q26.** Queensland first for sales and case studies (87% of 2025 weather claims by count)?

**Q27.** Which insurer panel do the pilot customers work for most? That is the first
insurer-intake integration to build.
