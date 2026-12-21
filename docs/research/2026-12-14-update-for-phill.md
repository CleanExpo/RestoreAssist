# RestoreAssist update for Phill, 14/12/2026

From Rana. A plain-English account of what I did, why, what it changes for customers, and what
I need from you. The technical detail behind every point is in three documents in the code:
the platform audit, the market strategy, and the question list. All are named at the end.

---

## In short

- **I fixed seven problems that affect money, safety or security**, and added a new way to
  draw a floor plan in seconds.
- **The biggest money fixes:**
  - invoices now name the business and show its ABN, which a valid tax invoice requires;
  - every business can now issue credit notes; before, only the first business on the
    platform each year could;
  - each business has its own invoice numbers, so two staff can no longer issue the same one.
- **The biggest safety fix:** when a job's build year was never recorded, the asbestos safety
  check let strip-out go ahead. It now stops it until a safety plan is recorded.
- **Nothing is live yet.** All of it is saved, but none of it has gone to customers. Releasing
  it is your decision.
- **I need 4 approvals and about 20 decisions from you.** The most important are pricing, and
  whether technicians may sign off their own jobs.

---

## 1. What I did, and what it changes for customers

### 1.1 A floor plan from a typed list of rooms

- **Before:** a technician drew every room by hand on site, wall by wall.
- **Now:** they type a list such as "Kitchen 4.2x3.6, Lounge 5x4.5, Hallway 9x1.2". RestoreAssist
  then:
  - draws a to-scale plan, with the rooms arranged along a hallway the way Australian and New
    Zealand houses are usually built;
  - adds doors;
  - shows a live preview before anything goes on the plan.
- If the office has already entered the affected areas, the list is filled in for them.
- **Why it matters:** less time drawing on site, and a plan that matches the rooms the office
  recorded.
- **What I kept as you decided:** the plan's ceiling height is not used for billing (your
  RA-7610 decision), and room areas are kept exactly as entered.
- I researched competing products before building this. That research is the floor plan
  document listed at the end.

### 1.2 Invoices name the business, with its ABN

- **The problem:** an invoice raised by a manager or technician showed *that person's* details
  as the seller: sometimes their own name, sometimes no ABN at all, sometimes just
  "RestoreAssist".
- **Why it matters:** a tax invoice must show the seller's identity and ABN (ATO rules), and
  an insurer or client receiving an invoice from "Dave" rather than "Coastal Restoration Pty
  Ltd" looks unprofessional.
- **Now:** every invoice shows the business's name, ABN, address, logo, phone and email. That
  applies to the PDF, the email and the client's online link. It is the same rule reports
  already follow.

### 1.3 One set of invoice numbers per business

- **The problem:** invoice numbers belonged to the person raising the invoice. An owner and a
  manager in the same business could both issue invoice RA-2026-0001.
- **Why it matters:** Xero and the accounts then hold two different invoices with one number,
  which causes reconciliation errors and confuses clients and insurers.
- **Now:** the whole business shares one sequence. When this goes live, each business's next
  number starts above the highest number any of its staff has used this year, so no number is
  ever reused.
- **One visible effect:** a business whose manager had their own run of numbers will see its
  numbers jump once. That is expected and harmless.

### 1.4 Credit notes work for every business

- **The problem:** credit-note numbers must be unique across the whole platform, but each
  business started counting at 0001. Once any business had issued CN-2026-0001, every other
  business's first credit note failed with an error. In practice, only the first business
  each year could issue credit notes at all.
- **Now:** credit notes always get a free number, so every business can issue them.
- **The trade-off:** a business's credit-note numbers may skip some numbers, because a number
  another business already holds is passed over. The ATO does not require consecutive
  numbers. The proper fix, numbers unique per business, needs a database change, which is
  yours to approve (question C2).

### 1.5 Xero changes are no longer ignored

- **The problem:** when something changed in Xero, such as an invoice being paid, Xero
  notified RestoreAssist. But RestoreAssist looked for that information under the wrong
  heading, so it ignored every notification. Only a regular background check, every 15
  minutes, kept the two in step.
- **Now:** RestoreAssist reads the heading Xero actually uses, so it acts on every Xero
  notification as intended.

### 1.6 A security gap on the live site, closed

- **The problem:** the code includes special sign-in routes used only by our automated
  testing. They can sign in as any user. They are meant to be switched off on the live site,
  but the switch relied on a setting our hosting company (DigitalOcean) never provides. One
  wrong setting would have opened them to the internet.
- **Now:** these routes refuse to work on the live web address, whatever the settings say.
  Testing is unaffected.

### 1.7 The asbestos safety check, made safe when the build year is unknown

- **The problem:** the safety check is meant to treat a house with no recorded build year as
  possibly containing asbestos. Because of the way "unknown" was stored, an unrecorded year
  was treated as "built after the ban", so strip-out on suspected asbestos could go ahead with
  no safety plan.
- **Why it matters:** this is a worker safety and WHS compliance risk.
- **Now:** an unknown year always counts as a possible asbestos risk. Houses with a recorded
  build year after 2003 still go through without prompts.

### 1.8 Smaller fixes

- **Floor plan uploads are limited to 20 MB.** One very large upload could slow the server
  for everyone. The limit matches the one for evidence photos.
- **An old, wrong asbestos rule was removed.** A leftover file nobody used held an outdated
  rule (it treated only pre-1985 buildings as a risk). It was deleted so nobody wires it back in.
- **One colour corrected** to match the brand palette rules.

### 1.9 The audit, the strategy and the question list

- **A full platform audit:** every open problem I found, ranked by priority, each with the
  exact place in the code as evidence.
- **A market strategy:** where RestoreAssist can win against Encircle, Cotality, Loop Logics
  and Ascora, and what to change in positioning, pricing and product to get there.
- **A question list for you:** pricing first.

---

## 2. How I worked, and why you can trust it

- **I respected your decisions.** I changed things so the assigned technician could sign off
  a job and generate its scope. The automated checks then showed you had deliberately kept
  both with the office: sign-off because it is a lifecycle step, scope generation because it
  spends the business owner's AI key. I reversed my change, and it is now question B1 for you.
- **Every fix is proven, not assumed.** For each fix I first wrote an automated check showing
  the problem happening, then made the fix and showed the check passing.
- **The whole product was re-checked.** I ran all 25,940 automated checks:
  - 25,256 pass, and 676 are routinely skipped.
  - 8 fail, none because of my work. Seven fail in exactly the same way on your current
    version, without my changes; they are problems with this computer's setup, not the product.
    The eighth is an unreliable check that passes on most runs and is in an area I did not
    touch.
- **Nothing reached customers.** No change has gone live, no customer data was touched and no
  database was changed. All of it is saved as 32 separate, labelled changes, ready for your
  approval.
- **Nothing I could not verify is claimed as done.** There is no test database on this
  computer, so I could not walk the ten-step job flow by hand. I recommend one walk-through
  after release, as manager and as technician (see section 5).

---

## 3. What I need from you: approvals

These are actions only you can authorise.

| # | Approval | What it does | My recommendation |
| --- | --- | --- | --- |
| C1 | **Release the 32 saved changes to customers** | Everything in section 1 goes live. The site updates about 16 minutes after release. | Yes, with one walk-through straight after. |
| C2 | **The credit-note database change** | Makes credit-note numbers unique per business, so no numbers are skipped. | Yes. It is small, and it removes the trade-off described in 1.4. |
| C3 | **Merge your own safety work** (error tracking, health monitoring, data breach plan) | This is your `ra-ops-safety` work, which is ready and does not conflict with mine. | Yes. The breach plan matters for privacy law obligations. |
| C4 | **The water damage standard's name on customer pages** | Your ruling says the edition is AS-IICRC S500:2025, but an earlier decision (RA-8844) keeps the IICRC name off customer pages until you rule. Two customer-facing places still say "S500:2021": a line on the pricing page, and the instructions the AI follows when it writes scopes. | Rule on RA-8844 so both can be fixed. |

---

## 4. What I need from you: pricing decisions

### 4.1 What we charge today

| Item | Today |
| --- | --- |
| Main plan | A$99 a month including GST, for 50 reports a month (plus 10 extra in the first month) |
| Free trial | 15 days, 50 reports, no card needed |
| Founding customers | 60 days free, then A$99 a month (your decision, 02/10/2026) |
| Extra reports | 8 for A$20, 25 for A$50, 60 for A$100 |
| Add-ons | Nine separate add-ons at A$11 a month each, including technician seats at A$11 per technician |
| AI | Every customer must bring their own AI account key, or no report can be written |
| New Zealand | Charged in Australian dollars. NZ GST is 15% and comes out of the same A$99, so we keep less from an NZ customer than from an Australian one. |
| Annual plan | None |
| Volume above 500 reports | The pricing page says "talk to us", but there is no price behind it |

**For comparison:** Encircle, the best-known competitor, charges a flat monthly price with
**unlimited users**. Its listed prices are about US$270 to US$650 a month, depending on size.

### 4.2 The numbers I need first

We cannot set prices well without these, and only you can get them from Stripe and the
database:

1. How many paying customers, and how many are on the founding offer?
2. How many reports a typical customer writes each month, and how many the busiest write.
3. How many customers buy extra-report packs, and which ones.
4. How many customers take each add-on, especially technician seats.
5. How many trial users become paying customers, and how many stop at the "bring your own AI
   key" step.
6. How many customers cancel each month, and why.
7. How many New Zealand customers there are.

### 4.3 The pricing decisions

| # | Decision | My recommendation, and why |
| --- | --- | --- |
| P1 | **Charge per report, per job, or per business?** | Per business, in tiers by jobs per month, with unlimited users. Customers value jobs closed and paid, not PDFs. Unlimited users also stops teams sharing one login, which hides who did the work. |
| P2 | **Which tiers, and what is in each?** | For example Solo, Crew and Panel, with the Panel tier for insurer-panel contractors. I have proposed no prices until we have the numbers in 4.2. Does A$99 stay as the entry price? |
| P3 | **Keep "bring your own AI key"?** | Include AI in the plan with a fair-use limit, at least in the higher tiers. Most restorers do not have an AI key, so this is probably where many trials stop (question 5 in 4.2 will show it). |
| P4 | **Fold the nine A$11 add-ons into tiers?** | Yes, mostly. Nine separate small subscriptions are hard to buy and hide the true monthly price. Keep only usage-based extras. |
| P5 | **Keep technician seats at A$11 each?** | Drop them if we move to unlimited users. |
| P6 | **Extra-report pack prices** | The 8- and 25-report packs cost more per report than the plan; the 60-pack costs less. Is that intended? Do packs stay under job tiers? |
| P7 | **Price New Zealand in NZ dollars?** | Yes, set so we keep the same amount as in Australia. Do it once the NZ safety rules are built. |
| P8 | **Add an annual plan?** | Yes. For example, two months free for paying yearly. It helps cash flow and reduces cancellations. |
| P9 | **A price above 500 reports a month** | This becomes the top tier. Who answers "talk to us" today? |
| P10 | **A catastrophe surge option?** | Consider a short-term per-job option during declared disasters. In 2025, 255,000 of Australia's 294,000 weather claims were in Queensland, concentrated in a few events. |
| P11 | **Existing and founding customers when prices change** | Keep current paying customers on their price for at least 12 months, and honour the founding customers' 60-day promise as made. |
| P12 | **The A$22 lifetime option** | It is shown only to your own email address and looks like a test. Can we remove it? |
| P13 | **The pricing page line "Reports structured on IICRC S500:2021 sections"** | Remove it, update it to AS-IICRC S500:2025, or reword it without the standard's name? This depends on your RA-8844 ruling (C4). |

---

## 5. What I need from you: product decisions

| # | Decision | Today | Options |
| --- | --- | --- | --- |
| B1 | **May the assigned technician sign off a job, and generate its scope?** | Only the office can. Your decision, which I respected. So the record of who signed shows the office person, not the technician who was on site. | (a) keep as is; (b) the technician signs off, scope stays with the office; (c) both. I suggest (b): scope generation spends the owner's AI key. |
| B2 | **When a team member leaves, what happens to their open jobs?** | They lose access, which is correct, but their open jobs stay assigned to them until the office notices. | (a) unassign automatically; (b) a new person must be chosen first; (c) offer the choice when removing. I suggest (c). |
| B3 | **One job record, not two** | "Make a Report" and "My Jobs" are two separate kinds of job record, each with its own long entry form. A job started one way does not appear in the other. | Approve one job record, with reports produced from it. This is the foundation for everything in the strategy. |
| B4 | **Recurring invoices: build or remove?** | Customers can set them up, but no invoice is ever produced. Customers may think it works. | Build it properly, or remove it. I suggest removing it from view now and building it later if customers ask. |
| B5 | **Phone notifications when a technician is assigned a job** | Phones are registered, but no notification is ever sent. | Which notification service and account do we use, and who holds the Apple and Google access? |
| B6 | **An Accounts role** | There are three roles: technician, manager and admin. | Add a role that sees money but cannot change site records. That is how many offices are staffed. |
| B7 | **Security certification** | We have none. Loop Logics claims ISO 27001. Insurers ask about this before features. | Start ISO 27001 or SOC 2 preparation? With what budget? |

---

## 6. Strategy decisions

The full reasoning is in the market strategy document.

| # | Decision | Why |
| --- | --- | --- |
| S1 | **Position RestoreAssist as "the system that keeps a restorer on insurer panels"**, not as an AI report writer | Panel membership is the contractor's business. Insurers such as Suncorp and IAG are tightening panels and demanding real-time job information. Our safety checks, evidence rules and drying records already prove compliance, and the US-centric competitors cannot quickly copy the Australian safety rules. An AI report writer, by contrast, is easy for anyone to copy. |
| S2 | **Sell in Queensland first** | 87% of Australia's 2025 weather claims by number were in Queensland, and the product already handles Queensland's own asbestos rule. |
| S3 | **Build next, in this order:** one job record; equipment sizing and alerts when drying stalls; insurer scorecards; automatic job intake from insurer networks | These move the numbers panel managers judge: cycle time, rework and evidence quality. Encircle and Cotality already sell the drying features, and Loop Logics sells the insurer intake. |
| S4 | **Which insurer panel do our pilot customers work for most?** | That is the first insurer integration to build. |

**How we will know it worked:**

- fewer insurer requests for more information on each claim;
- a shorter time from first site visit to invoice;
- more revenue per customer than today's A$99 plan, without more cancellations.

---

## 7. What happens next

1. **You:** approve C1, release, and say whether the C2 database change can go in with it.
2. **Me:** one walk-through of the full job flow on the live site straight after release, as
   a manager and as a technician, with a written report to you.
3. **You:** send the seven numbers in 4.2, and your answers to P1 to P3. I will then draft
   tier prices and a new pricing page for your review. Nothing changes for customers until
   you approve it.
4. **You:** rule on RA-8844, and answer B1 and B3. Those unblock the most product work.
5. **Me:** start the "one job record" work as soon as B3 is decided.

---

## The documents behind this update (in the code)

- `docs/audits/2026-12-14-platform-audit.md`: the full audit, with evidence for every finding.
- `docs/research/2026-12-14-market-strategy.md`: market, competitors, positioning, pricing
  options and a 90-day plan.
- `docs/research/2026-12-14-questions-for-phill.md`: the complete question list, with code
  references.
- `docs/research/2026-12-14-floor-plan-improvement-plan.md`: the floor plan research.

Market figures come from the Insurance Council of Australia (2025 weather losses, April 2026
update), Insurance News (Suncorp's repair panel, IAG's claims changes), and public price
listings for Encircle (Capterra, TrustRadius, FitGap).
