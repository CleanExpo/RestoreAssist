# RestoreAssist independent check — 21/12/2026

Target: http://localhost:3217, commit `98488a3b5b338b97e3884100a96e07737564e286`.
Database unavailable on purpose. Chromium at 1440x900, 768x1024 and 390x844.

## Defects in the 12 cells

### Malformed invoice link is treated as a temporary outage
- URL: http://localhost:3217/invoices/public/not-a-real-token
- A person opening a nonsense invoice token sees “Invoice didn’t load” and “This is a temporary problem on our side, and your link is fine.” The API returns 500. They are not told the link is invalid. The page is `noindex, nofollow` and shows no invoice data.

### Malformed portal link does not say the link is invalid
- URL: http://localhost:3217/portal/not-a-real-token
- A person sees “Portal error” and “An unexpected error occurred. Please try again.” They are not told the link is invalid. The page is `noindex, nofollow` and shows no private job data. A Next.js “1 Issue” badge is also on the page.

### Capture links stay rate-limited and say the link is fine
- URLs: http://localhost:3217/capture/not-a-real-token and http://localhost:3217/capture/0123456789abcdef0123456789abcdef
- `/api/capture/...` kept returning 429 even after a wait of more than 10 minutes and with a different `x-forwarded-for` on each check. The page says “Your capture session didn’t load” and “your link is fine.” A 429 is not proof of an outage. A person with a made-up capture token is not told the link is invalid.

### Well-formed invite during the database outage has no retry button
- URL: http://localhost:3217/invite/abababababababababababababababababababababababab
- `/api/invites/...` returns 500. The page shows only “Failed to load invite” and a Login link. There is no “Try again” button. The person is not told the invite is invalid or to ask for a new link, but they also cannot retry from the page.

## Other defects seen while checking

### Portal “Go Home” is hard to read
- URLs: http://localhost:3217/portal/not-a-real-token and http://localhost:3217/portal/7f3c2a10-1b2c-4d3e-8f40-123456789abc
- “Go Home” sits on a dark card with very low contrast, especially at 390x844. “Try Again” is readable.

### Sign-up helper covers the confirm-password field on tablet
- URL: http://localhost:3217/signup at 768x1024
- The Margot panel sits over the right side of Confirm Password. The field can still be used from the uncovered part, and Margot can be dragged.

### Phone sign-up placeholders are cut off
- URL: http://localhost:3217/signup at 390x844
- Password and confirm-password placeholders show as “Create a passw” and “Confirm your pa” because the show/hide eye sits on the text. Typing still works.

### Invoice and portal outage pages load, but invite outage is a dead end
- Well-formed invoice, sign and portal links during the outage showed a retry control and did not call the link invalid, expired or not found. Invite did not.

## What passed
- J1 happy at all three sizes: a visitor can go from `/pricing` to a working `/signup` form.
- J1 invalid at all three sizes: malformed email, short password and mismatched confirmation stay on `/signup`, the page says why, and no successful `POST /api/auth/register` was made.
- Malformed `/sign/not-a-real-token` says “Invalid or expired signing link”, with `noindex, nofollow`, no private data and no signing form.
- Malformed `/invite/not-a-real-token` says “Invite not found”, with `noindex, nofollow`, no private data and no accept form.
