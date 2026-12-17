# Installing RestoreAssist on your own server

RestoreAssist runs in your own cloud account. Your job records, photos and AI keys stay with
you, and you pay your hosting provider directly. RestoreAssist supplies the software, the updates
and your licence.

> **Status:** early release. Some steps below still need help from RestoreAssist support
> (marked *with support*). They are being removed one by one.

## What you need before you start

| Item | Where it comes from | Rough cost |
| --- | --- | --- |
| A DigitalOcean account in your business's name | digitalocean.com | Pay as you go |
| Your RestoreAssist licence | Sent to you by RestoreAssist when you subscribe | Your RestoreAssist plan |
| A Supabase account for photo storage | supabase.com | From US$25 a month |
| An email-sending account for invoices and invites | Mailtrap or similar | Usually free for small volumes |
| An AI key (Anthropic, OpenAI, Google Gemini or OpenRouter) | Your chosen provider | Pay per use |

Hosting on DigitalOcean is about US$35 to US$50 a month for the app and database, plus storage.

## Step 1: create the app

1. Sign in to your DigitalOcean account.
2. Choose **Create**, then **App**, then **Import from a spec**, and upload the file
   `deploy.template.yaml` that came with your licence. *(with support for the first copies)*
3. Choose the **Sydney** region. This keeps your data in Australia.
4. DigitalOcean shows a list of settings to fill in. Fill them in from Step 2, then choose
   **Create app**.

The first start takes about 15 minutes. DigitalOcean creates your own database, sets it up, and
starts RestoreAssist.

## Step 2: the settings you fill in

| Setting | What to enter |
| --- | --- |
| `RESTOREASSIST_LICENCE` | The licence text RestoreAssist sent you, pasted exactly |
| `NEXTAUTH_SECRET`, `CREDENTIAL_ENCRYPTION_KEY`, `CLIENT_PORTAL_JWT_SECRET`, `CRON_SECRET` | A different long random value for each. Never reuse one, and never share them |
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | From your Supabase project's **Settings, API** page |
| `MAILTRAP_API_KEY`, `SENDER_EMAIL` | From your email-sending account, with your own verified domain |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `NEXT_PUBLIC_GOOGLE_ANDROID_WEB_CLIENT_ID` | Required for now *(with support)*. A later release makes these optional |
| `STRIPE_WEBHOOK_SECRET` | Required for now; any long random value if you do not take card payments *(with support)* |
| `GIT_SHA` | Filled in by RestoreAssist with the release you are installing |

Your secrets are stored in your DigitalOcean account. RestoreAssist cannot see them.

## Step 3: sign in and add your AI key

1. Open the web address DigitalOcean gives your app.
2. Create your owner account.
3. Go to **Settings, AI providers** and add your AI key.

## Step 4: connect your team's phones

1. On a computer, sign in and go to **Settings, Connect a phone**.
2. On the phone, open the camera, point it at the code, and tap the link.
3. Sign in with your own account.

The code holds only your server's web address. It does not sign anyone in. If the page says the
address is not set, fill in `NEXT_PUBLIC_APP_URL` and deploy again. The RestoreAssist apps in the
App Store and Google Play do not open your own server yet, so use the phone's browser.

## Your licence

- RestoreAssist checks your licence when it starts and once a day. The check happens on your
  own server. **Nothing about your jobs or clients is sent to RestoreAssist.**
- If your licence passes its end date, you get **14 days' grace** with a reminder banner.
- After the grace period, RestoreAssist switches to **read-only**: you can still open, print and
  export everything, but cannot create new jobs until the licence is renewed. Your data is never
  locked away.

## What your copy tells RestoreAssist

Your copy sends one small report to `https://restoreassist.app` about a minute after it starts, and
then once every 24 hours while it runs. It tells us which release you are on and whether your copy
is working. The report has three things in it:

| Sent | What it is |
| --- | --- |
| Version | The release you are running (the `GIT_SHA` setting) |
| Health | Yes or no: your database can be reached and the required settings are filled in |
| Your licence text | The same text RestoreAssist sent you, so we know which licence the report is for. It contains your licence number, business name, plan, number of seats, end date and add-ons |

Nothing else is in the report: no jobs, clients, staff, photos, counts, web address or error
messages. RestoreAssist keeps the licence number, version, health and time of the last report, and
does not keep the licence text. As with any internet connection, our server also sees the network
address the report came from, and uses it for a short time to block floods of requests.

If the report cannot be sent, your copy carries on as normal and tries again the next day. The
report is still sent after a licence has ended. A copy with no licence sends nothing.

## Updates

RestoreAssist publishes each new release. Updating applies any database changes to your own
database first, then switches over. *(Automatic updates with a backup and rollback are a later
release.)*

## Backups

Turn on daily backups for your database in DigitalOcean (**Databases, your database, Backups**).
Your hosting provider holds your backups; RestoreAssist does not.
