# RestoreAssist round 2 — 21/12/2026

Target: http://localhost:3217, commit `0227d398cfe3ff151118e37e9103b068adad9d4d`.
Database unavailable on purpose. Chromium at 1440x900, 768x1024 and 390x844.
Fresh `x-forwarded-for` values: 198.51.100.51–63.

## Still-open defects in the 12 cells

### Malformed invoice link is treated as a temporary outage
- URL: http://localhost:3217/invoices/public/not-a-real-token
- A person opening this nonsense invoice token sees “Invoice didn’t load” and “This is a temporary problem on our side. Please wait a minute and try again.” The API returns 500. They are not told the link is invalid. The page is `noindex, nofollow` and shows no invoice data. Refresh and Try again keep the same temporary-outage wording.
- A shorter nonsense token, `/invoices/public/abc`, does say “Invoice not found” and asks the person to contact the business for a new link. The brief’s example malformed token does not.

### Malformed portal link does not say the link is invalid
- URL: http://localhost:3217/portal/not-a-real-token
- A person sees “Portal error” and “An unexpected error occurred. Please try again.” They are not told the link is invalid. The page is `noindex, nofollow` and shows no private job data. The same wording appears for a well-formed portal token during the outage.

### Capture links stay rate-limited
- URLs: http://localhost:3217/capture/not-a-real-token and http://localhost:3217/capture/0123456789abcdef0123456789abcdef
- `/api/capture/...` kept returning 429 with `retry-after: 600` after more than 10 minutes of silence, after a further 12 minutes of silence, and with a different `x-forwarded-for` on each check. The page says “Your capture session didn’t load” and “This is a temporary problem on our side.” A 429 is not proof of an outage. A person with a made-up capture token is not told the link is invalid.

## Other still-open defects

### Portal “Go Home” is hard to read
- URLs: http://localhost:3217/portal/not-a-real-token and http://localhost:3217/portal/7f3c2a10-1b2c-4d3e-8f40-123456789abc
- “Go Home” sits on a dark card with very low contrast, especially at 390x844. “Try Again” is readable. A Next.js “1 Issue” badge is also on the page.

### Sign-up helper covers the confirm-password field on tablet
- URL: http://localhost:3217/signup at 768x1024
- The Margot panel sits over the right side of Confirm Password. The field can still be used from the uncovered part.

### Phone sign-up password placeholder is cut off
- URL: http://localhost:3217/signup at 390x844
- The empty password placeholder shows as “Create a passw” because the show/hide eye sits on the text. Typing still works.

## Challenge of the other auditor’s cells

- J1-visitor-desktop-happy: held. Pricing to signup, refresh, back, double-click and slow phone load still reached a usable form.
- J1-visitor-tablet-happy: held. Required fields stayed usable; Margot overlay did not stop typing in Confirm Password.
- J1-visitor-phone-happy: held. Menu Start free, refresh, back and slow load still reached a usable form.
- J1-visitor-desktop-invalid: held. Malformed email, short password and mismatch stayed on /signup with a visible reason and no successful register POST. Empty submit, odd input, refresh and double click also stayed refused.
- J1-visitor-tablet-invalid: held. Same refusals at 768x1024, including slow-network invalid submit.
- J1-visitor-phone-invalid: held. Same refusals at 390x844.
- J10-client-desktop-unexpected: broken. Invoice, sign, portal and invite well-formed links showed Try again and did not call the link invalid, including refresh, Try again, back and slow network; capture `/capture/0123456789abcdef0123456789abcdef` returned 429, which is not proof of an outage.
- J10-client-tablet-unexpected: broken. Same four links held at 768x1024; capture returned 429.
- J10-client-phone-unexpected: broken. Same four links held at 390x844, including slow network; capture returned 429.
- J10-client-desktop-invalid: FAIL confirmed. `/invoices/public/not-a-real-token` and `/portal/not-a-real-token` were not called invalid; `/capture/not-a-real-token` returned 429 and was not called invalid. Sign and invite malformed links were called invalid, with noindex and no action form.
- J10-client-tablet-invalid: FAIL confirmed. Same invoice, portal and capture observations at 768x1024.
- J10-client-phone-invalid: FAIL confirmed. Same invoice, portal and capture observations at 390x844.
