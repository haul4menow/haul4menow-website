# Haul4MeNow website — standalone Render deployment package

This folder is the complete, deployable version of the Haul4MeNow website
(the Muse-built copy, `haul4menow-website-2`) for hosting on Render:

- `public/` — the site's built frontend (copied from
  `../site-package/frontend/`; if the site is ever rebuilt in Muse,
  re-copy that folder over `public/`).
- `server.js` — a small zero-dependency Node server that serves the
  frontend and implements the backend the site expects: quote/order
  queue, rolling 31-day pickup windows, owner window closures, and
  Stripe Payment Link storage. Data lives in one SQLite file on
  Render's persistent disk, so the queue survives restarts and deploys.
- `render.yaml` — Render Blueprint: paid Starter web service (always
  on) + 1 GB persistent disk at `/var/data`. The free plan cannot be
  used — it sleeps after 15 idle minutes and its disk is wiped, which
  would erase the queue.
- `package.json` — `npm start` runs the server. No dependencies to
  install (Node's built-in SQLite is used); needs Node 22 or newer,
  which is Render's current default.

## API contract (already implemented — for reference)

`POST /actions` with `{ "action": ..., "args": {...} }`, returning
`{ "data": ... }` or `{ "error": ... }`. Actions: `submitQuote`,
`submitPartnerInquiry` (the For Partners page intake — saves into the
same queue, tagged PARTNER), `getWindows`, `listQuotes`, `updateQuote`,
`updateBlock`, `getPaymentLinks`, `setPaymentLink`, `deletePaymentLink`
(lowercase spellings from the backend contract work too). Pickup windows are
8 AM–12 PM, 12–4 PM, 4–8 PM America/Los_Angeles, one booking each,
rolling 31 days. On first start the server seeds the known
closures: **Dec 11, 2026 all day; Dec 9, 2026 8 AM–12 PM, 12–4 PM and
4–8 PM; Dec 10, 2026 8 AM–12 PM** — seeded once only, so reopening a
date in the queue is never undone by a restart. (Before Dec 9, 2026
the windows were 8–10 AM, 12–2 PM, 4–6 PM; the server remaps stored
slot keys on existing databases automatically at startup.)

## Dispatch sync endpoint (queue → Haul4MeNow Dispatch app)

`GET /sync/quotes` returns the entire quote queue as JSON
(`{ "quotes": [ ... ] }`, oldest first, same field names as the
owner-queue `listQuotes` output). It exists so the Haul4MeNow Dispatch
app can import booked/scheduled website jobs — customer, phone, email,
service, address, preferred date and window, estimate, and queue
status — without anyone re-typing them. The endpoint is **read-only**:
it cannot create, change, or delete anything.

It is protected by its own secret, separate from the owner password:

- The request must send the header `x-sync-token` with a value exactly
  equal to the `SYNC_TOKEN` environment variable.
- If `SYNC_TOKEN` is not set, or the header is missing or wrong, the
  endpoint answers **401** and returns nothing.

**Deploy step:** in Render, open the `haul4menow-website` service →
**Environment** tab → add `SYNC_TOKEN` with a value **you choose
yourself** (a long random string — treat it like a password, don't
reuse the owner password) → Save; Render restarts the service with it
in place. That same value then has to be given to the Dispatch sync
through the secure credential flow so it can authenticate — never put
it in code, in the repo, or in chat.

## Dispatch app (hosted, installable)

The Dispatch app lives inside this same service at
**https://haul4menow.com/dispatch** — no separate hosting. It is an
installable web app (PWA): an owner Dispatch board (Today / Upcoming /
Completed, create-a-job form, one-tap driver assignment, driver
roster) and a mobile Driver view (my jobs in run order, next-job card,
Apple/Google Maps links, and the Start → Arrived → Loaded → Dump stop
→ Completed flow; a job cannot be completed until at least one
confirmation photo and a signature are recorded). Jobs are stored in
the same SQLite database (`dispatch_jobs` / `dispatch_drivers`
tables); photos and signatures are stored on the persistent disk next
to the database file. Booked/scheduled website quotes can be imported
from inside Dispatch (the "Website queue import" button) — importing
the same quote twice never creates a duplicate, and imported jobs
start unassigned, tagged "Website queue". The `/sync/quotes` endpoint
above keeps working unchanged for the Muse-space Dispatch sync.

**Password setup:** Dispatch has its own password, separate from the
owner-queue password. In Render, open the `haul4menow-website`
service → **Environment** tab → add `DISPATCH_PASSWORD` with a value
**you choose yourself** → Save; Render restarts the service with it in
place. Until it is set, `/dispatch` shows a "not configured" notice
and stays closed. Never put the value in code, in the repo, or in
chat.

**Install on iPhone:** open **haul4menow.com/dispatch** in **Safari**,
log in with the dispatch password, tap the **Share** button, then
**Add to Home Screen** → **Add**. A "Dispatch" icon lands on the home
screen and opens the app full-screen, like a regular app.

## Owner login gate

The owner queue actions (`listQuotes`, `updateQuote`, `updateBlock`,
`setPaymentLink`, `deletePaymentLink`) are protected by the
`OWNER_PASSWORD` environment variable: the browser prompts for a login
(any username, password = that value) the first time the queue view
loads. The public actions (`submitQuote`, `getWindows`,
`getPaymentLinks`) stay open — customers need them, and the order form
itself reads the payment-link setup. **Always set OWNER_PASSWORD
before the site takes real traffic** — without it the queue is open
and the server logs a warning.

## Deploy steps (in Rokk's own Render account — do these on the MacBook)

Render deploys from a Git repository, so the one prep step is getting
this `render-app` folder into a repo Render can see:

1. **Put this folder in a GitHub repo.** Easiest with no tools: sign in
   at github.com → **+ → New repository** → name it `haul4menow-website`
   → Create. On the empty repo page choose **uploading an existing
   file** and drag in ALL the contents of this `render-app` folder
   (`server.js`, `package.json`, `render.yaml`, `README.md`, and the
   whole `public` folder) so `render.yaml` sits at the repo root →
   **Commit changes**. (Using git locally works too — push the folder's
   contents to the repo root.)
2. **Create the service from the Blueprint.** In Render (dashboard.
   render.com) → **New → Blueprint** → connect the GitHub repo from
   step 1 → Render reads `render.yaml` and shows one web service,
   `haul4menow-website`, on the **Starter** plan plus a 1 GB disk.
3. **Set the owner password.** When the Blueprint form asks for
   `OWNER_PASSWORD` (it's marked "sync: false", i.e. type-it-here),
   enter a password for the owner quote queue and keep it somewhere
   safe — it's what the queue login asks for.
4. **Approve the cost and deploy.** Review: Starter ≈ **$7/month** +
   disk ≈ **$0.25/month**. Click **Apply / Create**. First deploy takes
   a few minutes; the service gets an address like
   `https://haul4menow-website.onrender.com`.
5. **Test on the onrender.com address before touching DNS:**
   - The homepage and all pages load.
   - On **Order online** / **Request a quote**, the pickup-window
     calendar loads, Dec 11 shows closed, and Dec 9 shows all three
     windows (8 AM–12 PM, 12–4 PM, 4–8 PM) closed.
   - Submit one clearly-marked TEST request, then open the footer
     **Owner: quote queue** link, log in with the password from step 3,
     and confirm the test request is sitting in the queue. (Delete it
     later from the queue's Archived status if you like — test data
     does not carry into anything else.)
6. **Only after step 5 passes:** add the custom domains in Render
   (service → **Settings → Custom Domains** → add `haul4menow.com`
   and `www.haul4menow.com`), then make the GoDaddy changes in
   `../hosting-and-dns-plan.md` §5 — delete the domain forwarding,
   point `@` at Render's `216.24.57.1` A record (confirm the IP Render
   shows matches), and change the `www` CNAME from `web.polsia.app`
   to the exact `…onrender.com` hostname from step 4. Do not touch the
   nameservers.

### Alternative to step 2 — manual Web Service (no Blueprint)

**New → Web Service** → same repo → Runtime **Node**, Build Command
`npm install`, Start Command `npm start`, Plan **Starter** → then
**Settings → Disks → Add Disk**: name `haul4menow-data`, mount path
`/var/data`, 1 GB → then **Environment** tab, add: `DATABASE_PATH` =
`/var/data/haul4menow.db`, `TZ` = `America/Los_Angeles`,
`OWNER_PASSWORD` = your queue password, `STRIPE_ACCOUNT_NAME` =
`Haul4MeNow`, `STRIPE_LIVEMODE` = `false`. Same result as the
Blueprint; the Blueprint is fewer clicks.

## Environment variables

| Variable | Value | Notes |
|---|---|---|
| `DATABASE_PATH` | `/var/data/haul4menow.db` | Set by render.yaml. Locally, `DATA_DIR` or `./data/` is used instead. |
| `OWNER_PASSWORD` | *(you choose)* | Queue login gate. Set at deploy; change anytime in Render's Environment tab. |
| `SYNC_TOKEN` | *(you choose)* | Secret for the read-only `GET /sync/quotes` dispatch-sync endpoint (sent as the `x-sync-token` header). Endpoint stays closed (401) until this is set. See "Dispatch sync endpoint" above. |
| `DISPATCH_PASSWORD` | *(you choose)* | Login password for the hosted Dispatch app at `/dispatch`. Page shows a "not configured" notice and stays closed until this is set. See "Dispatch app (hosted, installable)" above. |
| `STRIPE_ACCOUNT_NAME` | `Haul4MeNow` | Display name shown in the queue's Stripe section. |
| `STRIPE_LIVEMODE` | `false` | The Stripe account is in TEST mode. Flip to `true` only after switching Stripe to live in Stripe itself AND pasting the live payment links into the queue — the site only stores owner-pasted Payment Links, no Stripe secret keys are used or needed. |
| `TZ` | `America/Los_Angeles` | Keeps window dates on Pacific time. |

## Local test (optional)

```sh
npm start            # http://localhost:3000, data in ./data/
curl -X POST localhost:3000/actions -H 'content-type: application/json' \
  -d '{"action":"getWindows","args":{}}'
```
