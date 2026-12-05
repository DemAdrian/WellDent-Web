# Online booking: plan and decisions

Context for the online appointment website (this repo, `WellDent-Web`) and its link to the local
WellDent system. Keep a copy in the local `WellDent` repo too, so both projects share it.

## Goal

Replace the clinic's booking through Facebook and Messenger. Patients request appointments on a
hosted website, and the request flows into the local WellDent system. Walk-in patients are still
handled only in the local system.

## Architecture

```text
Patient browser ──POST /api/book──▶ Netlify function ──rpc submit_booking──▶ Supabase
   (Netlify site)  ◀─read services──────────────────────────────────────────  │
                                                                              │
                         WellDent (local XAMPP, PHP) ◀──pull / write status───┘
                           staff confirm or reject
```

- **Website (this repo):** static landing, about and booking pages (HTML, CSS, JS) on Netlify's free
  subdomain: **<https://welldent-web.netlify.app>** (deploys automatically on push to `main`). A custom domain comes later, before the link is shared publicly on
  Facebook. One Netlify function, `netlify/functions/book.mjs`, receives the booking form.
- **Database:** Supabase. The SQL lives in `supabase/migrations/` in this repo. It is the contract
  between the two repos, so change it here first.
- **Local repo (`WellDent`):** a PHP sync that pulls new requests from the Supabase REST API, an
  "Online requests" screen where staff confirm or reject them, and status write-back plus a confirmation
  email through the existing SMTP setup (PHPMailer, `includes/reminders.php`).
- **Why pull instead of push:** the local machine sits behind the clinic's internet connection, so
  nothing on the internet can reach it, and that's intended.

## Repo layout

| Path | What |
| --- | --- |
| `supabase/migrations/001_online_booking.sql` | Tables, RLS, privileges, `submit_booking()` |
| `supabase/tests/001_online_booking_test.sql` | Run in the SQL Editor after changing the SQL. Every row should say PASS |
| `netlify/functions/book.mjs` | `POST /api/book`: Turnstile check, then `submit_booking()` |
| `supabase/migrations/002_patient_info.sql` | Approval link (`issue_intake_link()`), `get_intake()`, `submit_patient_info()`, `online_patient_info` |
| `supabase/tests/002_patient_info_test.sql` | Same as the 001 tests: every row should say PASS |
| `netlify/functions/intake.mjs` | `POST /api/intake`: checks the approval link, then `get_intake()` / `submit_patient_info()` |
| `public/welcome.html`, `public/js/welcome.js` | "Appointment confirmed" page, opened from the approval email |
| `public/patient-info.html`, `public/js/patient-info.js` | Patient Information Record form (same fields as WellDent's add patient form) |
| `public/js/intake-api.js` | Shared by the two pages above |
| `supabase/migrations/003_status_check.sql` | `check_status()`, `online_status_checks`, status-page form links |
| `supabase/tests/003_status_check_test.sql` | Same as the other tests: every row should say PASS |
| `netlify/functions/status.mjs` | `POST /api/status`: Turnstile check, then `check_status()` |
| `public/status.html`, `public/js/status.js` | "Check appointment status" page (linked from the landing page and the booking confirmation) |
| `public/` | The published site (Netlify serves only this folder) |
| `public/index.html` | Landing page. Clinic address, phone and Facebook link still to add |
| `public/index.html` (`#booking-dialog`), `public/js/book.js` | Booking pop-up on the landing page, in steps: 1 choose a time, 2 your details, 3 sent. Opened by `[data-open-booking]` links or `/?book` (old `/book.html` redirects there in `netlify.toml`). The Turnstile **site key** is on `#turnstile` in `index.html` (`data-sitekey`); `book.js` renders the box when step 2 opens |
| `public/js/booking-calendar.js` | Day/week time grid on the booking page, same look as WellDent's appointments calendar (`.cal-*` styles). Taken times from `get_busy_times()` show as "Booked" (no names); patients click a free half-hour |
| `supabase/migrations/004_busy_times.sql` | `online_busy_times` (pushed by WellDent), `get_busy_times()` for the calendar, taken-time check in `submit_booking()` |
| `public/js/config.js` | Supabase URL and publishable key (public, safe to commit) |
| `netlify.toml` | Publish folder, functions folder, security headers (CSP) |

An about page is still to come.

**Reference number:** patients see the first 8 characters of the request `id`, in uppercase
(e.g. `3F2A9C1B`). The local "Online requests" screen should show and search it the same way.

**Turnstile:** the real widget is set up for `welldent-web.netlify.app` and `localhost`. Its site key
is in `index.html`; its secret key is only in Netlify's `TURNSTILE_SECRET_KEY`. The site key and secret
key must come from the same widget, or every booking fails verification. If the custom domain is
added later, add it to the widget's hostnames too.

For testing without Cloudflare, use the test site key `1x00000000000000000000AA` together with the
test secret from Cloudflare's Turnstile docs ("Testing"). The test secret is deliberately not written
in this repo, because Netlify's secret scan fails the deploy when an environment variable's value
appears in the code.

**Netlify secret scan:** `SUPABASE_URL` is excluded in `netlify.toml` because it is public. Don't
exclude anything else; if the scan flags another value, take it out of the code instead.

## Security rules

- **The browser never writes to the database.** The booking form posts to `/api/book`. The function
  verifies the Cloudflare Turnstile token on the server, then calls `submit_booking()` with the secret
  key. (Supabase only checks CAPTCHAs on its sign-in endpoints, so a CAPTCHA in front of a direct
  `anon` insert would be skipped by any bot calling the REST API.)
- **The public `anon` key** (used in the website's JS) can only read active rows of `online_services`.
  It has no access at all to `online_appointments`, by both RLS and revoked privileges.
- **The secret (`service_role`) key** is used in two places only, both on servers:
  - Netlify environment variables, for the function.
  - `config/config.local.php` in the local repo (git-ignored), for the sync.
  It never appears in browser JavaScript or in git.
- **Validation lives in the database.** `submit_booking()` checks every field and the clinic rules,
  and table constraints back it up. Browser checks are only for convenience.
- **Rate limits** in `submit_booking()`: at most 3 requests per phone number per 24 hours, and 5 per
  IP per hour. Only a salted hash of the IP is stored.
- **Minimum data online:** name, phone, email, preferred time, service and notes. Dental
  charts, treatments and billing stay local only. The Patient Information Record (including medical
  history) passes through `online_patient_info` only until the local system imports it, and the local
  system then **deletes** the row.
- **Approval links:** `issue_intake_link()` returns a random 64-hex token and stores only its sha256.
  The link works while the request is `confirmed`, until midnight after the appointment day (Manila),
  and for one submission. The token is in the URL `#fragment`, so it never reaches server logs or
  Referer headers. The welcome and patient-info pages are `noindex` and not linked from the site.
- **Status page:** looking up a request needs its reference **and** the phone or email it was booked
  with, after Turnstile. `check_status()` counts every lookup per IP hash (10 per 15 minutes), and a
  miss returns `{"found": false}` instead of raising, so misses are counted too and nothing says which
  part was wrong. For a confirmed request whose patient information is still to come, it returns a new
  form link (`status_token_hash`, replaced on each lookup). It doesn't cancel the emailed link: the form
  accepts either.
- The Supabase free tier pauses after about a week of inactivity. The local system's regular polling
  should keep it active.

### Environment variables (Netlify)

| Name | Value |
| --- | --- |
| `SUPABASE_URL` | `https://<project>.supabase.co` |
| `SUPABASE_SECRET_KEY` | Secret / `service_role` key |
| `TURNSTILE_SECRET_KEY` | Cloudflare Turnstile secret |
| `IP_HASH_SALT` | Any long random string |

The Turnstile **site** key and the Supabase URL and **publishable/anon** key are public and go in the
page's JS.

## Clinic rules

| Rule | Value |
| --- | --- |
| Days open | Monday–Saturday (closed Sunday) |
| Hours | 9:00 AM – 4:00 PM (`clinic.opens` / `clinic.closes` in the local `config/config.php`) |
| Online start times | 9:00 AM – 3:00 PM, on the hour or half hour, so a 1-hour visit ends by 4 PM (WellDent's `clinic.last_start`) |
| Taken times | A time overlapping a local appointment, a pending request or a confirmed one (60 min each) can't be chosen or sent (since 004) |
| Booking window | At least 2 hours from now, at most 60 days ahead |
| Timezone | Asia/Manila. The form sends times with the `+08:00` offset |
| Dentists / chairs | 1 / 1, so patients don't choose a dentist |
| Services | From `online_services`, which the local system fills from its `procedures` table |
| Duration | Not fixed per service. Staff set the length when confirming (local default 60 min) |
| Fees | **Not shown online**, because prices vary |
| Clinic | "Dental Wellness", Naic Family Dental Clinic, Cavite. Phone, address and Facebook link still to come |

These rules are enforced in `submit_booking()`. If they change, update the function and this table
together. Holidays and closure days are not handled yet (see version 2).

## Database contract

### `online_services`

| Column | Notes |
| --- | --- |
| `name` (PK) | Shown in the form, stored on the request |
| `sort_order` | Order in the dropdown |
| `active` | Only active services are readable by `anon` and accepted by `submit_booking()` |

The form is unusable until this table has at least one active row. The local system keeps it in step
with `procedures`; until that sync exists, add rows by hand in the Supabase dashboard.

### `online_appointments`

| Column | Set by | Notes |
| --- | --- | --- |
| `id` (uuid) | DB | Also the patient's reference number |
| `full_name`, `phone`, `email`, `preferred_start`, `service`, `notes` | `submit_booking()` | Phone stored as `09XXXXXXXXX`. Email required (confirmations and local reminders use it), stored lowercase |
| `status` | DB / local | `pending` → `confirmed` / `rejected` / `cancelled` |
| `status_reason` | Local | Optional, included in the email (e.g. why it was rejected) |
| `confirmed_start` | Local | Required when confirmed. May differ from `preferred_start` |
| `local_appointment_id` | Local | `appointments.id` in the local database |
| `synced_at` | Local | Null until imported. This is the only "already imported" marker |
| `ip_hash` | Function | Rate limiting only |
| `created_at`, `updated_at` | DB | |

Importing is tracked by `synced_at`, not by a status, so the status only describes the booking.
Added by 002: `intake_token_hash`, `intake_expires_at` (set by `issue_intake_link()`) and
`intake_submitted_at` (set by `submit_patient_info()`; it stays after the info row is deleted).
Added by 003: `status_token_hash` (the status page's form link). `check_status()` also sets
`intake_expires_at`, so the form works from the status page even before WellDent emails a link.
`online_status_checks` (`ip_hash`, `created_at`) only holds the last day of lookups, for the rate limit.

### `online_patient_info`

| Column | Notes |
| --- | --- |
| `request_id` (PK) | `online_appointments.id` (deleted with it) |
| `submitted_at` | |
| `data` (jsonb) | Cleaned answers. Keys are the local `patients` column names from `includes/patient_record.php` and `patients/form.php`: text fields, `birth_date` (`YYYY-MM-DD`), `sex` (`female`/`male`), `phone` (`09…`), yes/no questions as JSON booleans (question 9 only for women; follow-ups only when "Yes"), `allergy_list` and `medical_conditions` as arrays of option keys (`na` only on its own), `blood_type`, plus `online_consent: true` and `consent_date`. Empty fields are left out |

If the paper form's fields or options change locally, change `submit_patient_info()` and
`public/js/patient-info.js` to match.

## Booking flow (version 1: request and confirm)

1. The patient fills in the form and passes Turnstile. The function calls `submit_booking()`, which
   validates everything and stores the row as `pending`. The patient sees the reference (`id`).
2. The local system polls every 1–5 minutes (and has a "Sync now" button):
   - `GET /rest/v1/online_appointments?synced_at=is.null&order=created_at.asc`
   - Saves each row locally keyed by its `id` (a unique `online_id` column), so a repeat pull can't
     import anything twice even if marking failed.
   - `PATCH /rest/v1/online_appointments?id=in.(…)` with `{"synced_at": "<now>"}`.
3. Staff match the request to an existing patient (by phone or email) or create a new one, then confirm
   or reject it. A confirmed request becomes a normal row in the local `appointments` table, which
   checks for clashes using `appointment_clash()` and `with_booking_lock()` in `includes/appointments.php`.
4. The local system writes back with
   `PATCH /rest/v1/online_appointments?id=eq.<id>` and
   `{"status", "status_reason", "confirmed_start", "local_appointment_id"}`, then emails the patient.
   If a confirmed appointment is later cancelled locally, it sets `cancelled` the same way.
5. Right after confirming, the local system calls `POST /rest/v1/rpc/issue_intake_link` with
   `{"p_request_id": "<id>"}`, which returns the token as a JSON string, and puts
   `https://welldent-web.netlify.app/welcome.html#t=<token>` in the confirmation email. Calling it
   again gives a new link and the old one stops working.
6. The patient opens the welcome page, then fills in the Patient Information Record.
7. The local system pulls `GET /rest/v1/online_patient_info?select=*&order=submitted_at.asc`, saves
   each `data` to the patient linked to that request (staff review it, it doesn't overwrite blindly),
   then `DELETE /rest/v1/online_patient_info?request_id=in.(…)`.

Headers for every call from PHP: `apikey: <secret key>` (plus `Authorization: Bearer <key>` if it is a
legacy JWT `service_role` key) and `Content-Type: application/json`.

Services sync: upsert with `POST /rest/v1/online_services` and `Prefer: resolution=merge-duplicates`,
and set `active = false` for procedures that should no longer be offered online.

**Version 2 (004):** the local system pushes booked times to `online_busy_times`, the booking page
shows them on its calendar, and `submit_booking()` rejects taken ones. Closure days (holidays) are
not handled yet.

## Local system facts (WellDent)

- PHP + MySQL on XAMPP, with PDO helpers `q`, `q_row`, `q_val` and `q_all` in `includes/db.php`.
- `appointments` columns: `patient_id`, `dentist_id`, `chair`, `starts_at`, `duration_min`,
  `procedure_name`, `status` (`pending`, `confirmed`, `arrived`, `in_treatment`, `completed`,
  `cancelled`, `no_show`), `notes` and `created_by`.
- The local appointment form doesn't block Sundays yet. A Mon–Sat config rule is still to be decided.
- To do locally: a table for imported online requests with a unique `online_id` (uuid), and the
  secret key and Supabase URL in `config/config.local.php`.

## Next steps

1. ~~Create the Supabase project and run the migration.~~ Done 2026-11-29, tests all pass.
   Only a test service ("Consultation") exists so far.
2. ~~Booking page.~~ Done.
3. Deploy to Netlify with the environment variables and real Turnstile keys. Site, variables and
   widget are set up (2026-11-29); confirm a real booking reaches `online_appointments`.
4. Add the real services, the clinic's contact details and an about page.
5. Local repo: the sync, the "Online requests" screen and the write-back.
6. ~~Run `002_patient_info.sql` and its tests.~~ Done 2026-12-03, checked end to end on the live site.
   Run `003_status_check.sql` and its tests. Local repo: issue the link on approval and add it to the
   email, then import and delete `online_patient_info`.
