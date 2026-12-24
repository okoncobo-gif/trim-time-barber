# Admin and barber passwords

How to change or reset staff passwords in TrimTime, while the app has no email-based "Forgot password?" (that comes after launch, once the shop has its own domain and email).

**Current state (2026-12-24):** the default `admin` password was replaced on 2026-12-24 using the Cloud Shell steps below. `admin` no longer works.

| I want to… | Who does it | Where |
| --- | --- | --- |
| Change the admin password, and I can sign in | Admin | App: Settings → Change admin password |
| Reset the admin password, and nobody can sign in | Owner with Google Cloud access | Cloud Shell |
| Reset a barber's password | Admin | App: Manage Barbers |

## 1. Change the admin password (you can sign in)

1. Go to `/staff` on the booking site and sign in as **Admin**.
2. Open **Settings** and find **Change admin password**.
3. Enter the current password, then the new one twice (at least 8 characters; 12 or more is better).
4. Press **Change**.

You stay signed in. Anyone else signed in as admin is signed out, and the old password stops working.

## 2. Reset the admin password from Google Cloud (nobody can sign in)

Use this when the admin password is forgotten. The new password stays inside Cloud Shell: only a one-way, salted hash of it is sent to Google Cloud, and nothing you type is saved in Cloud Shell's command history.

1. Open Cloud Shell: console.cloud.google.com, then the `>_` button at the top.
2. Paste this block. It asks for the new password twice and doesn't show what you type:

```bash
read -rsp "New admin password: " P1; echo
read -rsp "Type it again: " P2; echo
HASH=""
if [ "$P1" != "$P2" ]; then echo "The two didn't match. Run this block again."
elif [ ${#P1} -lt 12 ]; then echo "Use at least 12 characters. Run this block again."
else HASH=$(P="$P1" node -e 'const c=require("crypto"),s=c.randomBytes(16).toString("hex");console.log(s+":"+c.scryptSync(process.env.P,s,32).toString("hex"))'); echo "Hash ready."; fi
unset P1 P2
```

3. When it says `Hash ready.`, paste this block in the same Cloud Shell window. It sends the hash to the app, which restarts with it:

```bash
gcloud config set project project-2612a473-2c2c-4c6b-860
[ -n "$HASH" ] && gcloud run services update trim-time-barber --region=us-central1 --update-env-vars="ADMIN_PASSWORD_HASH=$HASH"
unset HASH
```

4. When the update finishes, sign in at `/staff` as **Admin** with the new password. Every old admin session is signed out.

To check that the app took the new password, this shows the log line it writes once per new hash:

```bash
gcloud logging read 'resource.labels.service_name="trim-time-barber" AND textPayload:"ADMIN_PASSWORD_HASH"' --limit=3 --format='value(timestamp,textPayload)'
```

## 3. Reset a barber's password

1. Sign in as **Admin** and open **Manage Barbers**.
2. Press the pencil next to the barber.
3. Type a new password under **Reset login password** (at least 4 characters) and press **Save Changes**.
4. Tell the barber the new password in person or by phone, not by text or email.

Saving signs that barber out on every device, and their old password stops working. Leaving the field blank keeps their current password.

## Good to know

- `ADMIN_PASSWORD_HASH` can stay on the Cloud Run service. The app uses each value only once, so a later change in Settings isn't undone by a restart or deploy. Running section 2 again makes a new hash, which resets the password again.
- Never put the password itself on the service. If a plain password lands in `ADMIN_PASSWORD_HASH` by mistake, the app ignores it and logs an error. Remove it, then run section 2 again:

```bash
gcloud run services update trim-time-barber --region=us-central1 --remove-env-vars=ADMIN_PASSWORD_HASH
```

- The older `ADMIN_PASSWORD` setting holds a plain password and only matters before any admin password has been set in the app or with a hash. Don't use it.
- Anyone who can change the Cloud Run service can reset the admin password this way, so keep access to the Google Cloud project to people who should be able to.
- Passwords are stored as salted scrypt hashes in the database, never as plain text.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| "The two didn't match" or "Use at least 12 characters" | Run the first block again. Nothing was changed. |
| The second block does nothing | The first block didn't finish with `Hash ready.`. Run it again, then the second block. |
| The new password doesn't work after the update | Run the log command above. If there's no "set from ADMIN_PASSWORD_HASH" line after the update, run sections 2 and 3 again. If it says the value "doesn't look like a password hash", remove it as shown above and start over. |
| A barber is locked out | Reset their password as in section 3. |

## Later (after launch)

- Email reset links ("Forgot password?") once the shop's domain and email (Brevo) are set up. The sign-in screen then offers it on its own.
- Stronger staff sign-in (attempt limits, email code, Google sign-in) is parked on the post-MVP backlog (TT-019).
