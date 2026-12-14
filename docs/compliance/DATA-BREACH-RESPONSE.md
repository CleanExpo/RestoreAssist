---
title: Data breach response plan
owner: Phill McGurk (until a privacy officer is named below)
last_reviewed: 2026-12-14
status: DRAFT for owner and legal review. Not legal advice.
---

# Data breach response plan

For a suspected loss of, or unauthorised access to, personal information held by
RestoreAssist, for customers in Australia and New Zealand. RestoreAssist holds
names, addresses, phone numbers, email addresses, property details, photos of
homes and insurance claim information for the restoration companies that use it
and for their clients (homeowners).

**Read this first.** Written 14/12/2026. Legal duties below are stated in plain
words from the sources listed in section 8, with what could and could not be read.
Anything marked **UNVERIFIED** was not confirmed against a source in this work and
must be confirmed by a lawyer or by the regulator's own page before it is relied
on. Whether the Australian scheme applies to RestoreAssist at all depends on facts
not in the repository (section 3).

## 1. Roles

Fill every blank before launch. A role with no name is a gap, not a formality.

| Role | Does | Name | Phone | Email | Backup |
| --- | --- | --- | --- | --- | --- |
| Incident lead | Runs the response, makes the notify decision, keeps the log | ______ | ______ | ______ | ______ |
| Technical lead | Contains the breach, preserves evidence, finds what was exposed | ______ | ______ | ______ | ______ |
| Privacy officer | Assesses harm, drafts notices, deals with the regulators | ______ | ______ | ______ | ______ |
| Communications | Sends the customer and affected-person notices | ______ | ______ | ______ | ______ |
| Legal adviser | Confirms the duties in section 3 apply and signs off notices | ______ | ______ | ______ | ______ |
| Insurer (cyber policy, if any) | Must usually be told early; check the policy terms | ______ | ______ | ______ | ______ |

External contacts (fill in; verify each is current):

| Who | Contact |
| --- | --- |
| Office of the Australian Information Commissioner (OAIC), data breach notification form | ______ (use the form on oaic.gov.au; UNVERIFIED, page could not be read) |
| NZ Privacy Commissioner, NotifyUs | ______ (privacy.org.nz, "NotifyUs" online form; see section 8) |
| Hosting (DigitalOcean support) | ______ |
| Email provider (Mailtrap) | ______ |
| Police / ReportCyber (cyber.gov.au) | ______ |

## 2. First hour (any suspected breach)

1. Write the time you learnt of it, who found it, and what was seen. Start the log
   (section 7). **This starts the assessment clocks.**
2. Contain: revoke the exposed key or session, take down the exposed page or
   bucket, rotate the secret. Rotating deployed secrets is owner-gated
   (`.claude/RULES.md` rule 30): the incident lead decides, a person does it.
3. Preserve evidence: do not delete logs or rows. Take the app's runtime logs
   (search `[error]`), `AuditLog` and `SecurityEvent` rows for the period, and the
   DigitalOcean access log. If data was lost rather than exposed, go to
   `docs/operations/RESTORE-RUNBOOK.md`.
4. Tell the incident lead and the privacy officer. Do not discuss it in public
   channels or with customers yet.

## 3. Does the law apply, and to whom

Work this out once, now, with the legal adviser, not during an incident.

- **Australia.** The Notifiable Data Breaches scheme is Part IIIC of the Privacy
  Act 1988 (Cth). It binds entities covered by the Australian Privacy Principles.
  Small businesses with annual turnover of $3 million or less are generally not
  covered, with exceptions (UNVERIFIED: stated from general knowledge; the OAIC
  page that states this could not be read). **Open: is the company that operates
  RestoreAssist covered? Is each customer company covered?** Customers that are
  covered may have their own duty to notify when RestoreAssist, which holds the
  data for them, is breached. Check the customer terms for a duty on RestoreAssist
  to tell them promptly. **Open: owner and legal adviser to answer.**
- **New Zealand.** The Privacy Act 2020 applies to agencies; whether it reaches an
  overseas agency carrying on business in New Zealand is UNVERIFIED (not on the OPC
  page read). A notifiable privacy breach is one
  that has caused, or is likely to cause, serious harm (OPC page, section 8).
- **Both.** Which regulator receives a notice, and whether it is decided by where the
  person lives or where the company operates, is UNVERIFIED. Ask the legal adviser
  before relying on a residence-based rule. Until then, keep a count of affected
  people by country so either answer can be acted on.

## 4. Australia: Notifiable Data Breaches scheme

Status of this section: **UNVERIFIED in detail.** The OAIC pages returned an access
error (HTTP 403) to the fetch tool on 14/12/2026. Only the section headings of Part
IIIC were read, from the Federal Register of Legislation (section 8). The steps
below are the scheme's structure as generally understood and must be checked
against the OAIC pages or the Act's text before use.

1. **Is it an eligible data breach?** Unauthorised access to, unauthorised
   disclosure of, or loss of personal information that is likely to result in
   serious harm to an affected person (Act s 26WE, heading confirmed; wording
   UNVERIFIED). Loss counts when unauthorised access or disclosure is likely.
2. **Suspected but not certain: assess.** Where there are reasonable grounds to
   suspect an eligible breach, an assessment must be carried out promptly and
   completed within 30 days of becoming aware (s 26WH, heading confirmed; the
   30 days is UNVERIFIED). Record the assessment and its reasons.
3. **Remedial action may remove the duty** if it is taken before serious harm
   occurs and makes serious harm no longer likely (s 26WF, heading confirmed;
   conditions UNVERIFIED).
4. **If notifiable:** prepare the statement (s 26WK, heading confirmed; contents
   UNVERIFIED but understood to include the entity's identity and contact details,
   a description of the breach, the kinds of information involved, and the steps
   recommended to affected people), give it to the OAIC, and notify affected people
   or publish it, as soon as practicable (s 26WL, heading confirmed; timing
   UNVERIFIED).

## 5. New Zealand: Privacy Act 2020

Source read: Office of the Privacy Commissioner, "NotifyUs of a serious privacy
breach", read 14/12/2026 (section 8). Points stated here are from that page.

1. **Notify the Privacy Commissioner** of a privacy breach that has caused, or may
   cause, serious harm. This is a legal duty. The agency decides for itself whether
   the threshold is met; the Commissioner's self-assessment tool is only a guide.
2. **When:** ideally within **72 hours** of becoming aware of a notifiable breach,
   even if the investigation is still going. The section 117 information must be
   given "as soon as practicable" and may be supplied later; failing to give it
   promptly may lead to enforcement action.
3. **How:** the NotifyUs online form. Updates can be added afterwards. A description
   of what happened need not contain personal information, and attachments should
   not contain customers' personal information.
4. **Tell the affected people** as soon as they can be told, unless an exception
   applies. The form asks how people were notified, or why not, and any delay.
5. **Penalties:** not stated on that page. Fine amounts are UNVERIFIED; do not rely
   on a figure from this plan.

## 6. Decision checklist

Tick as you go; the incident lead initials and times each line in the log.

- [ ] Time first aware recorded. Start whichever clocks section 3 says apply (AU: 30-day
      assessment, UNVERIFIED; NZ: aim for 72 hours). Until section 3 is answered, treat
      both as running. The AU assessment must also be a reasonable and expeditious
      one, not left to the last day (UNVERIFIED).
- [ ] What happened, in one paragraph, no personal information in it.
- [ ] Contained? Date and time, and how.
- [ ] What data: names, addresses, phones, emails, photos, claim details, payment
      data, passwords or tokens? List by table or file.
- [ ] How many people, and in which country each lives (AU, NZ, other).
- [ ] Which customer companies' data. Does a customer contract require us to tell them?
- [ ] Was the data encrypted or otherwise unreadable to whoever got it? (Say what
      evidence supports that; "probably" is not evidence.)
- [ ] Likely harm to each group: identity fraud, fraud against the insurance claim,
      physical safety (a home address with a vulnerable person), embarrassment,
      financial loss. Is serious harm likely?
- [ ] Remedial action that removes the likely harm, taken before harm occurred?
- [ ] Legal adviser's view on both countries.
- [ ] **Decision: notify / not notify**, by whom, when, with reasons written down.
      "Not notify" needs its reasons kept as carefully as "notify".
- [ ] AU: statement prepared, OAIC notified (date/time), affected people told or
      statement published (date/time).
- [ ] NZ: NotifyUs report made (date/time), people told or reason for not telling recorded.
- [ ] Customer companies told (date/time, what was said).
- [ ] Insurer told, if a cyber policy exists.
- [ ] Police or ReportCyber if crime is suspected.
- [ ] Fix recorded, and the control that would have stopped it added to the backlog.
- [ ] Review within 14 days: what failed, what changes.

## 7. Incident log (copy per incident)

| Date and time (UTC and local) | Who | What happened or was decided | Evidence kept (where) |
| --- | --- | --- | --- |
|  |  |  |  |

## 8. Sources

| Source | What was read | Read on |
| --- | --- | --- |
| Office of the Privacy Commissioner (NZ), "NotifyUs of a serious privacy breach", `https://www.privacy.org.nz/responsibilities/privacy-breaches/notify-us/` | Whole page, summarised by the fetch tool: duty to notify, 72 hours, section 117 information, NotifyUs form, telling affected people. The page shows no publication date. | 14/12/2026 |
| Federal Register of Legislation, Privacy Act 1988 (C2004A03712), `https://www.legislation.gov.au/C2004A03712/latest/text` | Contents only: Part IIIC headings for s 26WE, 26WF, 26WH, 26WK, 26WL. The body text was not on the page returned. | 14/12/2026 |
| OAIC, "About the Notifiable Data Breaches scheme" and the NDB overview page, `oaic.gov.au` | **Not read.** HTTP 403 on both addresses tried. | attempted 14/12/2026 |
| AustLII copy of the Act, sections 26WH, 26WK, 26WL | **Not read.** HTTP 403. | attempted 14/12/2026 |

Before this plan is relied on: read the OAIC scheme pages and Part IIIC in full, and
the Privacy Act 2020 (NZ) Part 6 with the Commissioner's guidance, and replace each
UNVERIFIED mark with what they say, or have the legal adviser do so.

## 9. Keep in step with the product

- Retention and deletion: `docs/compliance/DATA-RETENTION-POLICY.md`.
- Restore after loss: `docs/operations/RESTORE-RUNBOOK.md`.
- How we find out something is wrong: `docs/compliance/OBSERVABILITY-SETUP.md`. Note
  that the app records errors, not who read what: if a breach is by reading, the
  evidence is `AuditLog` / `SecurityEvent` rows and the host's access logs, and
  their completeness is UNVERIFIED.
