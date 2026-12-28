# TrimTime launch setup

**Status 2026-12-28: MVP live since Dec 24.** Done: shop details (step 0), database (step 1, Dec 13), scheduled job (step 2, running every 5 minutes, confirmed Dec 26), `PUBLIC_URL` for confirm links in reminders (confirmed Dec 26), Twilio keys and A2P registration (step 4, Dec 20), admin password (step 5, Dec 24). Not done, post-MVP: email (step 3, waits for the shop domain, planned with Brevo) and the shop-named web address. The follow-up list is in [TrimTime-Requirements-Log.md](TrimTime-Requirements-Log.md#post-mvp-follow-ups).

These are the steps that need your Google Cloud, Twilio and email accounts. The code is ready for each one. Until a step is done, the app keeps working the way it does today.

Commands assume Google Cloud project `project-2612a473-2c2c-4c6b-860`, service `trim-time-barber`, region `us-central1`. Run them in Cloud Shell (console.cloud.google.com, the `>_` button at the top), which is already signed in.

```bash
PROJECT=project-2612a473-2c2c-4c6b-860
REGION=us-central1
SERVICE=trim-time-barber
gcloud config set project $PROJECT
# The account the app runs as (used to grant it access below)
SA=$(gcloud run services describe $SERVICE --region=$REGION --format='value(spec.template.spec.serviceAccountName)')
SA=${SA:-$(gcloud projects describe $PROJECT --format='value(projectNumber)')-compute@developer.gserviceaccount.com}
URL=$(gcloud run services describe $SERVICE --region=$REGION --format='value(status.url)')
```

If you come back in a new Cloud Shell session, paste this block again first.

Settings you add to the Cloud Run service stay in place across deploys, so each step below is done once.

## Order

1. Database (step 1). Do this before merging the release, so the first deploy already saves bookings.
2. Merge the release pull request. It deploys on its own, as before.
3. Scheduled job (step 2), email (step 3) and texts (step 4), in any order. Start the Twilio registration early, because the carriers can take weeks.
4. Before going public (step 5).

Bookings made on the current version are stored inside the container and are lost on the next deploy, as happens today. There is nothing to copy over.

## 0. Shop details

The shop's name, tagline, phone, address and services come from these settings on the Cloud Run service. The admin can change any of them later in Settings → Shop details, which then takes priority. Another shop runs the same code with its own values.

```bash
gcloud run services update $SERVICE --region=$REGION --update-env-vars="^|^SHOP_NAME=Most Faded Barbershop|SHOP_TAGLINE=Your one stop barbershop for everything you need to look great.|SHOP_PHONE=+1 224 360 0193|SHOP_ADDRESS=549 N Lake St, Mundelein, IL 60060|SHOP_SERVICES=Men's Haircut;Beard Trim;Head Shave;Hot Towel Shave"
```

(`^|^` tells gcloud the values are separated by `|`, because they contain commas, and an email address contains `@`.)

If the texts are registered with Twilio under another business (for example a company that runs the site for the shop), set that business too, so the text message terms and privacy policy name it:

```bash
gcloud run services update $SERVICE --region=$REGION --update-env-vars="^|^SHOP_LEGAL_NAME=Nextekhub|SHOP_LEGAL_EMAIL=you@example.com"
```

The site then has four pages to link to, for example in a texting registration: `/terms` (terms and conditions, the operator's own when SHOP_LEGAL_NAME is set), `/policies` (shop policies, a starter set to review in Settings), `/sms-terms` (text message terms) and `/privacy` (privacy policy). The server writes them out as plain HTML, so they read the same with or without JavaScript. Open one after setting the shop's details: until the name is set, they say they aren't ready.

## 1. Database: Cloud SQL for PostgreSQL (TT-001)

Cost: about $8 a month for the smallest machine (db-f1-micro, $0.0105 an hour in us-central1 on Google's pricing page) plus about $0.17 per GB a month of storage, so roughly $10 a month with 10 GB. The smallest machines have no uptime guarantee from Google, which is fine for a single shop.

```bash
# Turn on the APIs (once)
gcloud services enable sqladmin.googleapis.com secretmanager.googleapis.com

# Create the database server (takes a few minutes). Daily backups at 2 AM Chicago time.
gcloud sql instances create trimtime-db \
  --database-version=POSTGRES_16 --edition=ENTERPRISE --tier=db-f1-micro \
  --region=$REGION --storage-type=SSD --storage-size=10GB \
  --backup-start-time=08:00

gcloud sql databases create trimtime --instance=trimtime-db

# Make a strong password and create the app's database user
DB_PASS=$(openssl rand -base64 24 | tr -d '/+=')
gcloud sql users create trimtime --instance=trimtime-db --password="$DB_PASS"

# Store the connection address as a secret
CONN=$PROJECT:$REGION:trimtime-db
printf 'postgres://trimtime:%s@/trimtime?host=/cloudsql/%s' "$DB_PASS" "$CONN" | \
  gcloud secrets create trimtime-database-url --data-file=-

# Let the Cloud Run service read the secret and reach the database
gcloud projects add-iam-policy-binding $PROJECT --member="serviceAccount:$SA" --role=roles/cloudsql.client
gcloud secrets add-iam-policy-binding trimtime-database-url --member="serviceAccount:$SA" --role=roles/secretmanager.secretAccessor

# Connect the service to the database
gcloud run services update $SERVICE --region=$REGION \
  --add-cloudsql-instances=$CONN \
  --update-secrets=DATABASE_URL=trimtime-database-url:latest
```

The app creates its tables on first start. Its log then says `Database: PostgreSQL`. If it says `DATABASE_URL is not set`, the secret isn't attached.

## 2. Scheduled job: reminders and auto-approval on time (TT-027)

Cloud Run pauses the app when nobody is using it, so reminders and the one-hour auto-approval can run late. A Cloud Scheduler job wakes it every 5 minutes. Google gives 3 Scheduler jobs a month free per billing account.

```bash
gcloud services enable cloudscheduler.googleapis.com
JOB_TOKEN=$(openssl rand -hex 24)
printf '%s' "$JOB_TOKEN" | gcloud secrets create trimtime-job-token --data-file=-
gcloud secrets add-iam-policy-binding trimtime-job-token --member="serviceAccount:$SA" --role=roles/secretmanager.secretAccessor
gcloud run services update $SERVICE --region=$REGION --update-secrets=JOB_TOKEN=trimtime-job-token:latest

gcloud scheduler jobs create http trimtime-jobs --location=$REGION \
  --schedule="*/5 * * * *" --http-method=POST \
  --uri="$URL/api/jobs/run" --headers="X-Job-Token=$JOB_TOKEN"
```

To check it works, run the job once and look at its last attempt. An empty status means the app answered OK. A status with code 7 means the token didn't reach the app. Cloud Run's own request log can take a minute or two to show the call, so this is the quicker check.

```bash
gcloud scheduler jobs run trimtime-jobs --location=$REGION
sleep 30
gcloud scheduler jobs describe trimtime-jobs --location=$REGION --format='value(lastAttemptTime,status)'
```

### Web address for links in texts

The reminder text links to the customer's booking so they can confirm in one tap. The app needs its own address for that:

```bash
gcloud run services update $SERVICE --region=$REGION --update-env-vars=PUBLIC_URL=$URL
```

Use the shop's own domain instead of `$URL` once it points at the app (TT-041).

## 3. Email: password reset links

Post-MVP (TT-042). The plan is Brevo on the shop's own domain once it exists (TT-041). The steps below are for Resend, which the code supports today; Brevo needs a code change first.

The app sends reset links through Resend. Its free plan covers 3,000 emails a month and 100 a day, far more than a shop's password resets. Resend has you verify a domain you own (it gives you DNS records to add) so mail isn't marked as spam.

1. Sign up at resend.com, add and verify your domain, and create an API key with sending access.
2. Add the key and the sender address, plus the app's public address so links point to the right place:

```bash
printf '%s' 'PASTE_THE_RESEND_KEY' | gcloud secrets create trimtime-resend-key --data-file=-
gcloud secrets add-iam-policy-binding trimtime-resend-key --member="serviceAccount:$SA" --role=roles/secretmanager.secretAccessor
gcloud run services update $SERVICE --region=$REGION \
  --update-secrets=RESEND_API_KEY=trimtime-resend-key:latest \
  --update-env-vars="EMAIL_FROM=Most Faded Barbershop <no-reply@yourdomain.com>,PUBLIC_URL=$URL"
```

Use your own domain for `PUBLIC_URL` instead of `$URL` if the shop has one pointing at the app.

3. In the app, sign in as admin, open Settings, and save **Admin email**. Add each barber's email in **Manage Barbers**.

Until email is set up, the sign-in screen has no "Forgot password?". Barbers ask the admin, who sets a new password for them in **Manage Barbers** (the pencil on the barber, then **Reset login password**). That signs the barber out everywhere. The admin password is set or reset from Google Cloud, as in [ADMIN-PASSWORD.md](ADMIN-PASSWORD.md).

## 4. Texts: Twilio

Twilio charges about $0.0083 a text plus a carrier fee, and $1.15 a month for a number (Twilio's US pricing page). US carriers require every business that texts customers to register first (A2P 10DLC): a brand and a "campaign" describing the messages. Approval can take weeks, so start this first.

1. Create a Twilio account, upgrade it from trial, and buy a local number.
2. In the Twilio console, register the brand and a campaign for appointment notifications (booking confirmations, reminders, changes). Attach the number to the campaign.
3. Once the campaign is approved:

```bash
printf '%s' 'PASTE_THE_AUTH_TOKEN' | gcloud secrets create trimtime-twilio-token --data-file=-
gcloud secrets add-iam-policy-binding trimtime-twilio-token --member="serviceAccount:$SA" --role=roles/secretmanager.secretAccessor
gcloud run services update $SERVICE --region=$REGION \
  --update-secrets=TWILIO_AUTH_TOKEN=trimtime-twilio-token:latest \
  --update-env-vars="TWILIO_ACCOUNT_SID=ACxxxxxxxx,TWILIO_FROM=+1XXXXXXXXXX"
```

The app's log then says `SMS: sending via Twilio`, and the admin's message log shows texts as sent.

### Answers for Twilio's campaign registration

Replace `https://YOUR-ADDRESS` with the site's final address.

- **Campaign description:** Nextekhub runs the online booking site for Most Faded Barbershop in Mundelein, IL, and sends its appointment texts. Customers who book online and opt in get texts about their own booking: received, confirmed, changed or cancelled, and a reminder before the appointment. Barbers get texts about new and changed bookings on their schedule. No marketing.
- **How customers opt in:** On the online booking form at https://YOUR-ADDRESS, the customer enters their mobile number and ticks an unchecked box: "Text me about this booking. I agree to get appointment texts from Most Faded Barbershop, sent by Nextekhub, at the number above … Usually 2 to 5 texts per booking. Message and data rates may apply. Reply STOP to opt out, HELP for help." The box links to the text message terms and privacy policy. Booking works without ticking it.
- **Terms and conditions URL:** https://YOUR-ADDRESS/terms (Nextekhub's terms, with its own SMS section and a link to the shop's text message terms at /sms-terms)
- **Privacy policy URL:** https://YOUR-ADDRESS/privacy
- **Message frequency:** Varies, usually 2 to 5 messages per booking.
- **Sample messages** (exactly as the app sends them, with an example barber and date; texts start with the shorter name for texts if one is set):
  1. Most Faded Barbershop: We got your request for Sat, Jan 10, 2:00 PM with Chris. We'll text you when it's confirmed. Code K7Q2XM. Reply STOP to opt out.
  2. Most Faded Barbershop: Your appointment Sat, Jan 10, 2:00 PM with Chris is confirmed. See you soon!
  3. Most Faded Barbershop: Reminder — Sat, Jan 10, 2:00 PM with Chris. Please confirm you're still coming: tap https://YOUR-ADDRESS/my-booking?b=K7Q2XM-a1B2c3D4e5F6g7H8
     (Registered in Dec 2026 as "https://YOUR-ADDRESS → My Booking, code K7Q2XM". Since Dec 26 the link opens the booking directly; same purpose and site.)
  4. Most Faded Barbershop: Your appointment Sat, Jan 10, 2:00 PM has been moved to Sam. Code K7Q2XM.
  5. Most Faded Barbershop: Sorry — your appointment Sat, Jan 10, 2:00 PM has been cancelled. Please book again or call the shop.
  6. Most Faded Barbershop: Your appointment Sat, Jan 10, 2:00 PM with Chris is cancelled, as you asked. Book again anytime: https://YOUR-ADDRESS
     (Added Dec 27, 2026, when the customer cancels online. Same kind of text as sample 5, already covered by the campaign's "cancelled" texts.)
- **Opt-out, help:** STOP and HELP are handled by Twilio's built-in opt-out on the number.

## 5. Before going public

- **Admin password.** Done 2026-12-24: `admin` was replaced from Cloud Shell. To change or reset it later, see [ADMIN-PASSWORD.md](ADMIN-PASSWORD.md).
- **Barber logins.** Give each barber a password in Manage Barbers. If they forget it, set a new one for them there.
- **Admin mobile.** Save it in Settings so approval warnings reach you.

## Admin password

Change it in the app (Settings → **Change admin password**), or set or reset it from Cloud Shell when nobody can sign in. The full steps, including resetting barbers' passwords, are in [ADMIN-PASSWORD.md](ADMIN-PASSWORD.md).

## What each setting does

| Setting | Where | Without it |
| --- | --- | --- |
| `DATABASE_URL` | secret | Bookings are kept in the container and lost on every deploy |
| `JOB_TOKEN` | secret | Reminders and auto-approval run only when someone uses the app |
| `RESEND_API_KEY`, `EMAIL_FROM` | secret, variable | No "Forgot password?": the admin resets barbers' passwords, and the admin password is reset from Google Cloud |
| `PUBLIC_URL` | variable | Reminder texts have no confirm link (they say to enter the code under My Booking); reset links can't be emailed |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` | variable, secret, variable | Texts are logged in the dashboard but not sent |
| `ADMIN_PASSWORD_HASH` | variable (optional) | Admin password is `admin` until changed in Settings or set from Cloud Shell ([ADMIN-PASSWORD.md](ADMIN-PASSWORD.md)) |
| `ADMIN_PASSWORD` | variable (optional, older) | Plain-text admin password used until one is set in the app; prefer `ADMIN_PASSWORD_HASH` |
| `DB_POOL_SIZE` | variable (optional) | 5 database connections per app instance |
