// Haul4MeNow — standalone server for Render (or any Node host).
//
// Serves the packaged frontend from ./public and implements the same
// POST /actions contract the frontend was built against:
//   body: { "action": "<name>", "args": { ... } }
//   success: 200 { "data": ... }   failure: 4xx { "error": "<message>" }
// Action names are matched case-insensitively, so both the frontend's
// camelCase calls (submitQuote, getWindows, ...) and the lowercase names
// in the backend contract (submitquote, getwindows, ...) work.
//
// Storage: SQLite (Node's built-in node:sqlite — no dependencies) on the
// persistent disk. DB path resolution, first hit wins:
//   DATABASE_PATH env  ->  $DATA_DIR/haul4menow.db  ->  /var/data if it
//   exists  ->  ./data/haul4menow.db (local dev).
//
// Owner gate: the queue actions (listQuotes, updateQuote, updateBlock,
// setPaymentLink, deletePaymentLink, updateDriverLocation) require the OWNER_PASSWORD env var
// when it is set — HTTP Basic auth (any username, password = the env
// value), an `x-owner-password` header, or args.ownerPassword. The
// public actions (submitQuote, submitPartnerInquiry, getWindows,
// getPaymentLinks) stay open: the customer order form itself reads
// getPaymentLinks. If OWNER_PASSWORD is not set the owner actions are
// left open and a warning is logged — always set it in production
// (see README).
//
// Dispatch sync: GET /sync/quotes returns the whole queue as JSON for
// the Haul4MeNow Dispatch app's import. It is read-only and requires
// the SYNC_TOKEN env var, sent as the `x-sync-token` header. If
// SYNC_TOKEN is not set the endpoint always answers 401 (see README).
//
// Hosted Dispatch app: /dispatch is an installable PWA (owner board +
// driver view) served from ./public/dispatch, gated by the
// DISPATCH_PASSWORD env var (cookie session after login). If
// DISPATCH_PASSWORD is not set, /dispatch shows a "not configured"
// notice and its API stays closed. Jobs live in the dispatch_jobs
// table in the same SQLite database; job photos are stored on the
// persistent disk next to the database file.
//
// Customer order pages (added 2026-12-19, ported from the Muse
// artifact's server so the customer tracking link works on this
// standalone server too): every quote/order carries an unguessable
// `customer_token`; the site's page at #/track/<token> shows that one
// order through `getCustomerOrder`, and `findCustomerOrder` powers
// the Track my order lookup (reference + phone — it issues a token
// on first lookup for orders saved before tokens existed).
// `updateDriverLocation` (owner-gated, like the other queue actions)
// stores Dispatch's live driver position on the quote row; the
// customer page maps it only while a report exists, and completing
// or archiving the job clears it. Nothing is ever simulated. The
// older `trackorder` action for the /order PWA is unchanged.
//
// Per-order Stripe payment links (v18, added 2026-12-19): when the
// STRIPE_SECRET_KEY env var is set, setting or changing an order's
// final price in the owner queue also creates a Stripe Payment Link
// for exactly that amount (the "Haul4MeNow Job Payment" product),
// so the customer's Pay button opens a Stripe page with the total
// already locked in instead of the generic any-amount link where
// the customer types the amount. The generated link is stored on
// the order row (stripe_link_url / stripe_link_id /
// stripe_link_amount) and getCustomerOrder prefers it whenever it
// matches the amount due. A price change deactivates the old link
// and creates a fresh one; clearing the price or completing /
// archiving the order deactivates it. Without the key — or if any
// Stripe call fails — behavior is exactly the pre-v18 behavior: the
// price is still saved and the stored/global payment links remain
// the fallback. The key is only ever sent as the Authorization
// header to the Stripe API (base overridable via STRIPE_API_BASE,
// default https://api.stripe.com — used by the local tests); it is
// never logged and never returned in any response.

"use strict";

const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

// ---------------------------------------------------------------- config

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, "public");
const TIMEZONE = "America/Los_Angeles";

function resolveDbPath() {
  if (process.env.DATABASE_PATH) return process.env.DATABASE_PATH;
  if (process.env.DATA_DIR) return path.join(process.env.DATA_DIR, "haul4menow.db");
  if (fs.existsSync("/var/data")) return "/var/data/haul4menow.db";
  return path.join(__dirname, "data", "haul4menow.db");
}
const DB_PATH = resolveDbPath();
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const OWNER_PASSWORD = process.env.OWNER_PASSWORD || "";
const SYNC_TOKEN = process.env.SYNC_TOKEN || "";
const DISPATCH_PASSWORD = process.env.DISPATCH_PASSWORD || "";
const PHOTOS_DIR = path.join(path.dirname(DB_PATH), "dispatch-photos");
fs.mkdirSync(PHOTOS_DIR, { recursive: true });
const STRIPE_ACCOUNT_NAME = process.env.STRIPE_ACCOUNT_NAME || "Haul4MeNow";
const STRIPE_LIVEMODE = String(process.env.STRIPE_LIVEMODE || "false") === "true";
// v18: secret key for automatic per-order Payment Links. Empty =
// feature off, pre-v18 fallback behavior. Never logged.
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "";
const STRIPE_API_BASE = (
  process.env.STRIPE_API_BASE || "https://api.stripe.com"
).replace(/\/+$/, "");

// ---------------------------------------------------------------- schema

const db = new DatabaseSync(DB_PATH);
db.exec(`
CREATE TABLE IF NOT EXISTS quotes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL DEFAULT 'quote',
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  street TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT '',
  zip TEXT NOT NULL DEFAULT '',
  service TEXT NOT NULL DEFAULT '',
  customer_type TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  window_date TEXT,
  window_slot TEXT,
  load_size TEXT,
  material TEXT,
  estimate_low INTEGER,
  estimate_high INTEGER,
  estimate_total INTEGER,
  status TEXT NOT NULL DEFAULT 'new',
  payment_status TEXT NOT NULL DEFAULT 'unpaid',
  payment_amount INTEGER,
  payment_link_url TEXT,
  payment_ref TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS payment_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  amount INTEGER NOT NULL,
  url TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS payment_links_amount_unique ON payment_links (amount);
CREATE TABLE IF NOT EXISTS window_blocks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  slot TEXT,
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS dispatch_drivers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'Driver',
  vehicle TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS dispatch_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  service TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  date TEXT,
  window_slot TEXT,
  items TEXT NOT NULL DEFAULT '',
  price REAL,
  disposal INTEGER NOT NULL DEFAULT 0,
  driver_id INTEGER,
  status TEXT NOT NULL DEFAULT 'not_started',
  t_started INTEGER,
  t_arrived INTEGER,
  t_loaded INTEGER,
  t_dump_done INTEGER,
  t_completed INTEGER,
  photo_count INTEGER NOT NULL DEFAULT 0,
  signature INTEGER NOT NULL DEFAULT 0,
  signature_file TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  source_quote_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS dispatch_jobs_source_quote_unique
  ON dispatch_jobs (source_quote_id) WHERE source_quote_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS dispatch_photos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL,
  filename TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`);

// Seed the driver roster with the owner as Driver #1 (exactly once).
{
  const anyDriver = db.prepare("SELECT id FROM dispatch_drivers LIMIT 1").get();
  if (!anyDriver) {
    db.prepare(
      "INSERT INTO dispatch_drivers (name, role, vehicle, created_at) VALUES (?, ?, ?, ?)"
    ).run("Rokk", "Owner · Driver #1", "2018 GMC Sierra 1500", Date.now());
  }
}

// Seed the four window closures exactly once (a meta flag, so an owner
// reopening a date in the queue is never overridden by a restart).
const seeded = db.prepare("SELECT value FROM meta WHERE key = 'seeded_v1'").get();
if (!seeded) {
  const now = Date.now();
  const ins = db.prepare(
    "INSERT INTO window_blocks (date, slot, reason, created_at) VALUES (?, ?, ?, ?)"
  );
  // Dec 11, 2026 — whole date closed (birthday, no new jobs).
  ins.run("2026-12-11", null, "Closed — no new jobs", now);
  // Dec 9, 2026 — jobs already on the Work calendar.
  ins.run("2026-12-09", "8-12", "Closed — job already on the calendar", now);
  ins.run("2026-12-09", "12-4", "Closed — job already on the calendar", now);
  // Dec 10, 2026 — job already on the Work calendar.
  ins.run("2026-12-10", "8-12", "Closed — job already on the calendar", now);
  db.prepare("INSERT INTO meta (key, value) VALUES ('seeded_v1', '1')").run();
}

// ---------------------------------------------------------------- slot migration (Dec 9, 2026)
// Pickup windows changed from three 2-hour slots (8-10, 12-2, 4-6) to three
// 4-hour slots (8-12, 12-4, 4-8). Remap stored slot keys in window_blocks and
// quotes on existing databases. Whole-day blocks (slot NULL) are untouched.
// Idempotent: after the first run no old keys remain, so re-runs are no-ops.
{
  const SLOT_REMAP = [
    ["8-10", "8-12"],
    ["12-2", "12-4"],
    ["4-6", "4-8"],
  ];
  const migrated = db
    .prepare("SELECT value FROM meta WHERE key = 'slots_v2'")
    .get();
  if (!migrated) {
    for (const [oldKey, newKey] of SLOT_REMAP) {
      db.prepare("UPDATE window_blocks SET slot = ? WHERE slot = ?").run(newKey, oldKey);
      db.prepare("UPDATE quotes SET window_slot = ? WHERE window_slot = ?").run(newKey, oldKey);
    }
    db.prepare("INSERT INTO meta (key, value) VALUES ('slots_v2', '1')").run();
  }
  // Owner direction (2026-12-09): the Dec 9, 2026 evening window stays closed
  // — his Costa Mesa and Los Angeles jobs that evening overlap it. Add the
  // block if it isn't already there (checked every start; never duplicated).
  const eveningBlock = db
    .prepare("SELECT id FROM window_blocks WHERE date = '2026-12-09' AND slot = '4-8'")
    .get();
  if (!eveningBlock) {
    db.prepare(
      "INSERT INTO window_blocks (date, slot, reason, created_at) VALUES ('2026-12-09', '4-8', 'Closed — job already on the calendar', ?)"
    ).run(Date.now());
  }
}

// ---------------------------------------------------------------- customer tracking migration (Dec 19, 2026)
// The quotes table gains the customer-token and driver-position
// fields the customer order page needs. Existing databases (created
// before these fields existed) are upgraded in place: columns are
// added only when missing, and every order that does not have a
// customer token yet is backfilled with one, so links work for
// orders placed before this change. Idempotent — after the first
// run there is nothing left to add or backfill.
{
  const cols = db
    .prepare("PRAGMA table_info(quotes)")
    .all()
    .map((c) => c.name);
  const addCol = (name, type) => {
    if (!cols.includes(name))
      db.exec(`ALTER TABLE quotes ADD COLUMN ${name} ${type}`);
  };
  addCol("customer_token", "TEXT");
  addCol("driver_lat", "REAL");
  addCol("driver_lng", "REAL");
  addCol("driver_location_at", "INTEGER");
  // 36 lowercase hex chars from SQLite's CSPRNG — same token shape
  // as newCustomerToken() below.
  db.prepare(
    "UPDATE quotes SET customer_token = lower(hex(randomblob(18))) WHERE customer_token IS NULL"
  ).run();
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS quotes_customer_token_unique ON quotes (customer_token)"
  );
}

// ---------------------------------------------------------------- per-order Stripe link migration (v18, Dec 19, 2026)
// The quotes table gains the fields for the generated per-order
// Stripe Payment Link: its URL, its Stripe id (plink_…), and the
// dollar amount it was created for (so the customer page only
// serves it while it still matches the amount due). Same
// add-only-when-missing pattern as the migration above; nothing is
// backfilled — orders get a generated link the next time the owner
// sets or changes their price while STRIPE_SECRET_KEY is set.
{
  const cols = db
    .prepare("PRAGMA table_info(quotes)")
    .all()
    .map((c) => c.name);
  const addCol = (name, type) => {
    if (!cols.includes(name))
      db.exec(`ALTER TABLE quotes ADD COLUMN ${name} ${type}`);
  };
  addCol("stripe_link_url", "TEXT");
  addCol("stripe_link_id", "TEXT");
  addCol("stripe_link_amount", "REAL");
}

// ---------------------------------------------------------------- helpers

const SLOTS = [
  { slot: "8-12", label: "8 AM–12 PM" },
  { slot: "12-4", label: "12–4 PM" },
  { slot: "4-8", label: "4–8 PM" },
];
// en_route / in_progress added Dec 19, 2026 with the customer order
// page: they drive the "Driver on the way" / "In progress" steps of
// the customer status tracker and are set from the owner queue (or
// by updateDriverLocation, which moves a scheduled job to en_route).
const QUOTE_STATUSES = [
  "new",
  "contacted",
  "scheduled",
  "en_route",
  "in_progress",
  "completed",
  "archived",
];
const PAYMENT_STATUSES = ["unpaid", "link_sent", "paid", "refunded", "waived"];

function fail(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function referenceFor(id) {
  return `H4M-${String(id).padStart(4, "0")}`;
}

// A fresh unguessable token for an order's customer link (36 hex
// chars from the platform CSPRNG — same shape as the startup
// backfill's randomblob tokens).
function newCustomerToken() {
  return crypto.randomBytes(18).toString("hex");
}

// Phone comparison for the Track my order lookup: digits only, and a
// match when the numbers are equal or one is a suffix of the other
// (so a saved "(555) 010-0100" matches a typed "555-0100" and vice
// versa). At least 7 digits are required on both sides.
function phonesMatch(saved, given) {
  const a = String(saved ?? "").replace(/\D/g, "");
  const b = String(given ?? "").replace(/\D/g, "");
  if (a.length < 7 || b.length < 7) return false;
  return a === b || a.endsWith(b) || b.endsWith(a);
}

// Parses a typed reference ("H4M-0002", "H4M-2", or a bare number)
// into the quote id it names, or null when it names nothing.
function parseReference(reference) {
  const m = /^(?:H4M[-\s]?)?(\d{1,9})$/i.exec(String(reference ?? "").trim());
  if (!m) return null;
  const id = Number.parseInt(m[1], 10);
  return Number.isFinite(id) && id > 0 ? id : null;
}

// Today (YYYY-MM-DD) in America/Los_Angeles, via Intl — no date libs.
function todayInLA() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function addDays(ymd, n) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function rowToQuote(r) {
  return {
    id: r.id,
    reference: referenceFor(r.id),
    kind: r.kind,
    name: r.name,
    phone: r.phone,
    email: r.email,
    street: r.street,
    city: r.city,
    state: r.state,
    zip: r.zip,
    service: r.service,
    customerType: r.customer_type,
    description: r.description,
    windowDate: r.window_date,
    windowSlot: r.window_slot,
    loadSize: r.load_size,
    material: r.material,
    estimateLow: r.estimate_low,
    estimateHigh: r.estimate_high,
    estimateTotal: r.estimate_total,
    status: r.status,
    paymentStatus: r.payment_status,
    paymentAmount: r.payment_amount,
    paymentLinkUrl: r.payment_link_url,
    stripeLinkUrl: r.stripe_link_url ?? null,
    stripeLinkId: r.stripe_link_id ?? null,
    stripeLinkAmount: r.stripe_link_amount ?? null,
    paymentRef: r.payment_ref,
    customerToken: r.customer_token ?? null,
    driverLat: r.driver_lat ?? null,
    driverLng: r.driver_lng ?? null,
    driverLocationAt: r.driver_location_at
      ? new Date(r.driver_location_at).toISOString()
      : null,
    notes: r.notes,
    created_at: r.created_at,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

function findPaymentLink(amount) {
  if (amount == null) return null;
  const exact = db
    .prepare("SELECT * FROM payment_links WHERE amount = ?")
    .get(Number(amount));
  if (exact) return exact;
  return db.prepare("SELECT * FROM payment_links WHERE amount = 0").get() || null;
}

// ---------------------------------------------------------------- Stripe per-order payment links (v18)
//
// Plain HTTPS calls to the Stripe API (built-in fetch, form-encoded
// bodies — no dependencies). The secret key rides only in the
// Authorization header; it is never logged and never stored.

const STRIPE_PRODUCT_NAME = "Haul4MeNow Job Payment";

async function stripeApi(method, pathName, params) {
  const init = {
    method,
    headers: { authorization: `Bearer ${STRIPE_SECRET_KEY}` },
    // A stuck Stripe call must not hang the owner's price save.
    signal: AbortSignal.timeout(10_000),
  };
  if (params) {
    init.headers["content-type"] = "application/x-www-form-urlencoded";
    init.body = new URLSearchParams(params).toString();
  }
  const res = await fetch(`${STRIPE_API_BASE}/v1${pathName}`, init);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON error page — the status below is what gets logged */
  }
  if (!res.ok) {
    const msg = (json && json.error && json.error.message) || `HTTP ${res.status}`;
    throw new Error(`Stripe ${method} ${pathName} failed: ${msg}`);
  }
  return json;
}

// The "Haul4MeNow Job Payment" product the per-order links sell:
// found by name in the Stripe account on first use (its id is then
// cached in the meta table), or created when the account does not
// have it yet.
async function stripeProductId() {
  const cached = db
    .prepare("SELECT value FROM meta WHERE key = 'stripe_product_id'")
    .get();
  if (cached && cached.value) return cached.value;
  const list = await stripeApi("GET", "/products?active=true&limit=100");
  const found = ((list && list.data) || []).find(
    (p) => p && p.name === STRIPE_PRODUCT_NAME
  );
  const created = found
    ? found
    : await stripeApi("POST", "/products", { name: STRIPE_PRODUCT_NAME });
  if (!created || !created.id)
    throw new Error("Stripe did not return a product id.");
  db.prepare(
    `INSERT INTO meta (key, value) VALUES ('stripe_product_id', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(created.id);
  return created.id;
}

// Creates a fresh Payment Link for exactly `amountDollars` (a new
// Price on the shared product, then a link selling one of it).
// Returns { id, url }.
async function createStripePaymentLink(row, amountDollars) {
  const productId = await stripeProductId();
  const price = await stripeApi("POST", "/prices", {
    product: productId,
    currency: "usd",
    unit_amount: String(Math.round(Number(amountDollars) * 100)),
    "metadata[quote_id]": String(row.id),
  });
  if (!price || !price.id) throw new Error("Stripe did not return a price id.");
  const link = await stripeApi("POST", "/payment_links", {
    "line_items[0][price]": price.id,
    "line_items[0][quantity]": "1",
    "metadata[quote_id]": String(row.id),
    "metadata[reference]": referenceFor(row.id),
  });
  if (!link || !link.id || !link.url)
    throw new Error("Stripe did not return a payment link.");
  return { id: link.id, url: link.url };
}

async function deactivateStripePaymentLink(linkId) {
  await stripeApi("POST", `/payment_links/${encodeURIComponent(linkId)}`, {
    active: "false",
  });
}

// Best-effort upkeep of one order's generated link after an owner
// update has already been saved by the caller. NEVER throws: a
// Stripe failure is logged and the order keeps its saved price,
// with the stored/global links as the fallback, exactly as before
// v18. No-op when STRIPE_SECRET_KEY is not set.
async function syncStripeLinkForQuote(id) {
  if (!STRIPE_SECRET_KEY) return;
  const row = db.prepare("SELECT * FROM quotes WHERE id = ?").get(id);
  if (!row) return;
  const finished = row.status === "completed" || row.status === "archived";
  const amount = row.payment_amount == null ? null : Number(row.payment_amount);
  let deactivatedOld = false;
  try {
    // No live link should exist for a finished order or one with
    // no price: retire any stored link and drop the stored copy so
    // the customer page never serves a dead URL.
    if (finished || amount == null || !(amount > 0)) {
      if (row.stripe_link_id) {
        await deactivateStripePaymentLink(row.stripe_link_id);
        db.prepare(
          "UPDATE quotes SET stripe_link_url = NULL, stripe_link_id = NULL, stripe_link_amount = NULL WHERE id = ?"
        ).run(id);
      }
      return;
    }
    // Already a generated link for exactly this amount — in sync.
    if (
      row.stripe_link_url &&
      row.stripe_link_id &&
      Number(row.stripe_link_amount) === amount
    )
      return;
    if (row.stripe_link_id) {
      await deactivateStripePaymentLink(row.stripe_link_id);
      deactivatedOld = true;
    }
    const created = await createStripePaymentLink(row, amount);
    db.prepare(
      "UPDATE quotes SET stripe_link_url = ?, stripe_link_id = ?, stripe_link_amount = ? WHERE id = ?"
    ).run(created.url, created.id, amount, id);
  } catch (err) {
    console.error(
      `[stripe] payment-link upkeep for ${referenceFor(id)} failed: ${err.message}`
    );
    // If the old link was already retired but its replacement could
    // not be created, drop the stored copy so the customer page
    // falls back to the stored links instead of serving a dead one.
    if (deactivatedOld) {
      db.prepare(
        "UPDATE quotes SET stripe_link_url = NULL, stripe_link_id = NULL, stripe_link_amount = NULL WHERE id = ?"
      ).run(id);
    }
  }
}

function slotStatus(date, slot) {
  const blocks = db
    .prepare("SELECT * FROM window_blocks WHERE date = ?")
    .all(date);
  if (blocks.some((b) => b.slot === null)) return "closed";
  if (blocks.some((b) => b.slot === slot)) return "closed";
  const booked = db
    .prepare(
      "SELECT id FROM quotes WHERE window_date = ? AND window_slot = ? AND status != 'archived' LIMIT 1"
    )
    .get(date, slot);
  return booked ? "booked" : "open";
}

// ---------------------------------------------------------------- actions

const actions = {
  // 1. Save a quote request / online order; reserve the chosen window.
  submitquote(args) {
    const name = String(args.name ?? "").trim();
    const phone = String(args.phone ?? "").trim();
    if (!name) throw fail(400, "Please add your name so we know who the request is from.");
    if (phone.length < 7) throw fail(400, "Please add a phone number we can reach you on.");
    const kind = args.kind === "order" ? "order" : "quote";
    const windowDate = args.windowDate ?? null;
    const windowSlot = args.windowSlot ?? null;
    if (windowDate && windowSlot) {
      if (!SLOTS.some((s) => s.slot === windowSlot))
        throw fail(400, "That pickup window is not one of the daily windows.");
      if (slotStatus(windowDate, windowSlot) !== "open")
        throw fail(
          409,
          "That pickup window is no longer available — please pick another window."
        );
    }
    const estimateTotal =
      args.estimateTotal == null ? null : Number(args.estimateTotal);
    let paymentAmount = null;
    let paymentLinkUrl = null;
    if (kind === "order" && estimateTotal != null) {
      const link = findPaymentLink(estimateTotal);
      if (link) {
        paymentAmount = estimateTotal;
        paymentLinkUrl = link.url;
      }
    }
    const customerToken = newCustomerToken();
    const info = db
      .prepare(
        `INSERT INTO quotes (kind, name, phone, email, street, city, state, zip,
           service, customer_type, description, window_date, window_slot,
           load_size, material, estimate_low, estimate_high, estimate_total,
           payment_amount, payment_link_url, customer_token, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        kind,
        name,
        phone,
        String(args.email ?? ""),
        String(args.street ?? ""),
        String(args.city ?? ""),
        String(args.state ?? ""),
        String(args.zip ?? ""),
        String(args.service ?? ""),
        String(args.customerType ?? ""),
        String(args.description ?? ""),
        windowDate,
        windowSlot,
        args.loadSize ?? null,
        args.material ?? null,
        args.estimateLow == null ? null : Number(args.estimateLow),
        args.estimateHigh == null ? null : Number(args.estimateHigh),
        estimateTotal,
        paymentAmount,
        paymentLinkUrl,
        customerToken,
        Date.now()
      );
    const id = Number(info.lastInsertRowid);
    return {
      id,
      reference: referenceFor(id),
      token: customerToken,
      paymentLinkUrl,
      paymentAmount,
    };
  },

  // 1b. Partner intake from the For Partners page; saved into the same
  // queue, tagged PARTNER (mirrors the Muse artifact's action).
  submitpartnerinquiry(args) {
    const companyName = String(args.companyName ?? "").trim();
    const contactName = String(args.contactName ?? "").trim();
    const contactEmail = String(args.contactEmail ?? "").trim();
    if (!companyName) throw fail(400, "Please add your company name.");
    if (!contactName) throw fail(400, "Please add a contact name.");
    if (contactEmail.length < 3) throw fail(400, "Please add a contact email.");
    const programLabels = {
      "protection-plan": "Protection plan",
      retailer: "Retailer",
      returns: "Returns",
      "white-glove-delivery": "White-glove delivery",
    };
    const serviceLabels = {
      assembly: "Assembly",
      "haul-away-disposal": "Haul-away & disposal",
      "return-pickup": "Return pickup",
      "white-glove-delivery": "White-glove delivery",
    };
    const services = Array.isArray(args.servicesNeeded) ? args.servicesNeeded : [];
    const monthlyVolume = String(args.monthlyVolume ?? "").trim();
    const coverageZips = String(args.coverageZips ?? "").trim();
    const notes = String(args.notes ?? "").trim();
    const description = [
      "PARTNER INQUIRY",
      `Company: ${companyName}`,
      `Program type: ${programLabels[args.programType] || String(args.programType ?? "")}`,
      `Services needed: ${services.map((s) => serviceLabels[s] || String(s)).join(", ")}`,
      monthlyVolume ? `Estimated monthly LA volume: ${monthlyVolume}` : null,
      coverageZips ? `Coverage ZIPs wanted: ${coverageZips}` : null,
      notes ? `Notes: ${notes}` : null,
    ]
      .filter(Boolean)
      .join("\n");
    const customerToken = newCustomerToken();
    const info = db
      .prepare(
        `INSERT INTO quotes (kind, name, phone, email, street, city, state, zip,
           service, customer_type, description, window_date, window_slot,
           load_size, material, estimate_low, estimate_high, estimate_total,
           payment_amount, payment_link_url, customer_token, created_at)
         VALUES ('quote', ?, ?, ?, '', '', '', '', ?, 'PARTNER', ?, NULL, NULL,
           NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`
      )
      .run(
        contactName,
        String(args.contactPhone ?? ""),
        contactEmail,
        `partner-${String(args.programType ?? "")}`,
        description,
        customerToken,
        Date.now()
      );
    const id = Number(info.lastInsertRowid);
    return { id, reference: referenceFor(id), token: customerToken };
  },

  // 2. Rolling 31-day pickup-window calendar.
  getwindows() {
    const start = todayInLA();
    const blocks = db
      .prepare("SELECT id, date, slot, reason FROM window_blocks ORDER BY date, slot")
      .all();
    const days = [];
    for (let i = 0; i < 31; i++) {
      const date = addDays(start, i);
      const closed = blocks.some((b) => b.date === date && b.slot === null);
      days.push({
        date,
        closed,
        slots: SLOTS.map((s) => ({
          slot: s.slot,
          label: s.label,
          status: closed ? "closed" : slotStatus(date, s.slot),
        })),
      });
    }
    return { days, blocks, timezone: TIMEZONE };
  },

  // 2b. Customer order tracking for the /order app: the customer proves
  // it is their order with the reference from their confirmation plus the
  // phone number on the order. Returns only what a customer needs — no
  // owner notes, no other orders.
  trackorder(args) {
    const ref = String(args.reference ?? "").trim().toUpperCase();
    const m = ref.match(/(\d+)\s*$/);
    if (!m) throw fail(400, "Please enter your order reference, like H4M-0001.");
    const id = Number(m[1]);
    const row = db.prepare("SELECT * FROM quotes WHERE id = ?").get(id);
    const digits = (s) => String(s ?? "").replace(/\D/g, "");
    const given = digits(args.phone);
    if (!row || !given || (digits(row.phone) !== given && !digits(row.phone).endsWith(given.slice(-7)) )) {
      throw fail(404, "We could not find an order with that reference and phone number.");
    }
    const slot = SLOTS.find((s) => s.slot === row.window_slot);
    return {
      reference: referenceFor(row.id),
      kind: row.kind,
      status: row.status,
      service: row.service,
      description: row.description,
      windowDate: row.window_date,
      windowSlot: row.window_slot,
      windowLabel: slot ? slot.label : null,
      city: row.city,
      zip: row.zip,
      estimateLow: row.estimate_low,
      estimateHigh: row.estimate_high,
      estimateTotal: row.estimate_total,
      paymentStatus: row.payment_status,
      paymentAmount: row.payment_amount,
      paymentLinkUrl: row.payment_link_url,
      createdAt: new Date(row.created_at).toISOString(),
    };
  },

  // 2c. Customer order page: the full view of ONE order, found by its
  // unguessable customer link token — job details, pickup window and
  // address, estimate and final price, the real queue status for the
  // tracker, the driver's live reported position when Dispatch is
  // sharing one, and the order's Stripe payment link and status.
  // (Ported from the Muse artifact's getCustomerOrder, Dec 19, 2026.
  // This server stores no job coordinates, so jobLat/jobLng are null;
  // livemode follows this server's STRIPE_LIVEMODE env, the same
  // value getPaymentLinks reports.)
  getcustomerorder(args) {
    const token = String(args.token ?? "").trim();
    const row = token
      ? db.prepare("SELECT * FROM quotes WHERE customer_token = ?").get(token)
      : undefined;
    if (!row)
      throw fail(
        404,
        "That order link does not match any order. Check the link and try again, or look your order up with your reference and phone number."
      );
    // The Pay button uses, first, the order's generated per-order
    // Stripe link (v18) when one exists for exactly the amount due —
    // that is the amount-locked link for this price. Otherwise the
    // order's own stored link when the owner set one on the order;
    // otherwise the stored Stripe link for the amount due (final
    // price when set, else the estimate total), or the any-amount
    // fallback link.
    const due = row.payment_amount ?? row.estimate_total;
    let paymentLinkUrl =
      row.stripe_link_url &&
      due != null &&
      Number(row.stripe_link_amount) === Number(due)
        ? row.stripe_link_url
        : row.payment_link_url;
    if (!paymentLinkUrl) {
      if (due != null && due > 0) {
        const link = findPaymentLink(due);
        if (link) paymentLinkUrl = link.url;
      }
    }
    // Live tracking is shown only while a driver position is actually
    // stored for the job; a finished or archived job never shows one.
    const finished = row.status === "completed" || row.status === "archived";
    return {
      reference: referenceFor(row.id),
      kind: row.kind,
      name: row.name,
      service: row.service,
      description: row.description,
      street: row.street,
      city: row.city,
      state: row.state,
      zip: row.zip,
      windowDate: row.window_date,
      windowSlot: row.window_slot,
      loadSize: row.load_size,
      material: row.material,
      estimateLow: row.estimate_low,
      estimateHigh: row.estimate_high,
      estimateTotal: row.estimate_total,
      status: row.status,
      paymentStatus: row.payment_status,
      paymentAmount: row.payment_amount,
      paymentLinkUrl,
      livemode: STRIPE_LIVEMODE,
      jobLat: null,
      jobLng: null,
      driverLat: finished ? null : row.driver_lat,
      driverLng: finished ? null : row.driver_lng,
      driverLocationAt:
        finished || !row.driver_location_at
          ? null
          : new Date(row.driver_location_at).toISOString(),
      created_at: new Date(row.created_at).toISOString(),
    };
  },

  // 2d. Track my order lookup: given an order reference (H4M-0002)
  // and the phone number on the order, returns that order's customer
  // link token when both match the saved record. A single generic
  // error covers every mismatch so the lookup never reveals which
  // part was wrong. (Ported from the Muse artifact's
  // findCustomerOrder, Dec 19, 2026.)
  findcustomerorder(args) {
    const notFound =
      "We could not find an order with that reference and phone number. Check both and try again — the phone number must be the one on the order.";
    const id = parseReference(args.reference);
    if (id == null) throw fail(404, notFound);
    const row = db
      .prepare("SELECT id, phone, customer_token FROM quotes WHERE id = ?")
      .get(id);
    if (!row || !phonesMatch(row.phone, args.phone)) throw fail(404, notFound);
    let token = row.customer_token;
    if (!token) {
      // Orders saved before customer tokens existed get one on their
      // first successful lookup, so the link works for them too. (The
      // startup migration already backfills these; this is the
      // belt-and-braces path if a row is ever missing one.)
      token = newCustomerToken();
      db.prepare("UPDATE quotes SET customer_token = ? WHERE id = ?").run(token, id);
    }
    return { token, reference: referenceFor(id) };
  },

  // 3. Owner queue: all requests/orders, newest first, counts per status.
  listquotes(args) {
    const status = String(args.status ?? "all");
    const rows =
      status === "all" || !QUOTE_STATUSES.includes(status)
        ? db.prepare("SELECT * FROM quotes ORDER BY id DESC").all()
        : db
            .prepare("SELECT * FROM quotes WHERE status = ? ORDER BY id DESC")
            .all(status);
    const counts = {
      new: 0,
      contacted: 0,
      scheduled: 0,
      en_route: 0,
      in_progress: 0,
      completed: 0,
      archived: 0,
      all: 0,
    };
    for (const r of db.prepare("SELECT status, COUNT(*) AS n FROM quotes GROUP BY status").all()) {
      counts[r.status] = Number(r.n);
      counts.all += Number(r.n);
    }
    return { quotes: rows.map(rowToQuote), counts };
  },

  // 4. Update one queue entry (partial fields).
  async updatequote(args) {
    const id = Number(args.id);
    const row = db.prepare("SELECT * FROM quotes WHERE id = ?").get(id);
    if (!row) throw fail(404, "That queue entry no longer exists.");
    const sets = [];
    const vals = [];
    const set = (col, val) => {
      sets.push(`${col} = ?`);
      vals.push(val);
    };
    if (args.status !== undefined) {
      if (!QUOTE_STATUSES.includes(args.status))
        throw fail(400, `Unknown status: ${args.status}`);
      set("status", args.status);
      // A finished or shelved job stops sharing its driver's location
      // — the customer page goes back to the tracker alone.
      if (args.status === "completed" || args.status === "archived") {
        set("driver_lat", null);
        set("driver_lng", null);
        set("driver_location_at", null);
      }
    }
    if (args.notes !== undefined) set("notes", String(args.notes));
    if (args.windowDate !== undefined) set("window_date", args.windowDate || null);
    if (args.windowSlot !== undefined) set("window_slot", args.windowSlot || null);
    if (args.paymentStatus !== undefined) {
      if (!PAYMENT_STATUSES.includes(args.paymentStatus))
        throw fail(400, `Unknown payment status: ${args.paymentStatus}`);
      set("payment_status", args.paymentStatus);
    }
    if (args.paymentAmount !== undefined) {
      const amount = args.paymentAmount === null ? null : Number(args.paymentAmount);
      set("payment_amount", amount);
      // Setting an amount attaches the stored Stripe link for that amount
      // (exact match, else the any-amount fallback), unless this same call
      // also sets the link explicitly.
      if (args.paymentLinkUrl === undefined && amount != null) {
        const link = findPaymentLink(amount);
        if (link) set("payment_link_url", link.url);
      }
    }
    if (args.paymentLinkUrl !== undefined)
      set("payment_link_url", args.paymentLinkUrl || null);
    if (args.paymentRef !== undefined) set("payment_ref", String(args.paymentRef));
    if (sets.length) {
      db.prepare(`UPDATE quotes SET ${sets.join(", ")} WHERE id = ?`).run(...vals, id);
    }
    // v18: when this call touched the price or the status, bring
    // the order's generated Stripe payment link in step with what
    // was just saved (create / replace / retire). No-op without a
    // Stripe key, and it never fails this action — the update above
    // stands either way (see syncStripeLinkForQuote).
    if (args.paymentAmount !== undefined || args.status !== undefined) {
      await syncStripeLinkForQuote(id);
    }
    return rowToQuote(db.prepare("SELECT * FROM quotes WHERE id = ?").get(id));
  },

  // 5. Open/close a whole date or a single window on a date.
  updateblock(args) {
    const date = String(args.date ?? "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw fail(400, "A date (YYYY-MM-DD) is required.");
    const slot = args.slot ?? null;
    if (slot !== null && !SLOTS.some((s) => s.slot === slot))
      throw fail(400, `Unknown window slot: ${slot}`);
    if (args.blocked) {
      const existing = db
        .prepare(
          slot === null
            ? "SELECT id FROM window_blocks WHERE date = ? AND slot IS NULL"
            : "SELECT id FROM window_blocks WHERE date = ? AND slot = ?"
        )
        .get(...(slot === null ? [date] : [date, slot]));
      if (!existing) {
        db.prepare(
          "INSERT INTO window_blocks (date, slot, reason, created_at) VALUES (?, ?, ?, ?)"
        ).run(date, slot, String(args.reason ?? "Closed by owner"), Date.now());
      }
    } else {
      db.prepare(
        slot === null
          ? "DELETE FROM window_blocks WHERE date = ? AND slot IS NULL"
          : "DELETE FROM window_blocks WHERE date = ? AND slot = ?"
      ).run(...(slot === null ? [date] : [date, slot]));
    }
    return { ok: true, date, slot, blocked: Boolean(args.blocked) };
  },

  // 6. Connected account name + mode, stored Payment Links.
  getpaymentlinks() {
    const links = db
      .prepare("SELECT id, amount, url, label, created_at FROM payment_links ORDER BY amount ASC")
      .all();
    return { accountName: STRIPE_ACCOUNT_NAME, livemode: STRIPE_LIVEMODE, links };
  },

  // 7. Store/replace the link for a dollar amount (0 = any-amount fallback).
  setpaymentlink(args) {
    const amount = Number(args.amount);
    const url = String(args.url ?? "").trim();
    if (!Number.isFinite(amount) || amount < 0)
      throw fail(400, "Amount must be 0 (any amount) or a positive dollar total.");
    if (!/^https?:\/\/.{8,}$/.test(url))
      throw fail(400, "Paste a full Stripe payment link URL (https://buy.stripe.com/…).");
    db.prepare(
      `INSERT INTO payment_links (amount, url, label, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(amount) DO UPDATE SET url = excluded.url, label = excluded.label`
    ).run(amount, url, String(args.label ?? ""), Date.now());
    return {
      ok: true,
      link: db.prepare("SELECT * FROM payment_links WHERE amount = ?").get(amount),
    };
  },

  // 8. Remove a stored link by amount.
  deletepaymentlink(args) {
    const amount = Number(args.amount);
    db.prepare("DELETE FROM payment_links WHERE amount = ?").run(amount);
    return { ok: true, amount };
  },

  // 9. Dispatch driver-location report (owner-gated — see
  // OWNER_ACTIONS): pass the quote id with lat/lng to start or update
  // the share (a scheduled job moves to en_route, since a sharing
  // driver is on the way), or pass null lat/lng to stop sharing. The
  // customer page maps the position only while one is stored — it is
  // never simulated. (Ported from the Muse artifact's
  // updateDriverLocation, Dec 19, 2026.)
  updatedriverlocation(args) {
    const id = Number(args.id);
    const hasLat = args.lat !== undefined && args.lat !== null;
    const hasLng = args.lng !== undefined && args.lng !== null;
    if (hasLat !== hasLng)
      throw fail(400, "Send both latitude and longitude, or neither.");
    const row = db.prepare("SELECT status FROM quotes WHERE id = ?").get(id);
    if (!row) throw fail(404, "That job is not in the queue.");
    if (!hasLat) {
      db.prepare(
        "UPDATE quotes SET driver_lat = NULL, driver_lng = NULL, driver_location_at = NULL WHERE id = ?"
      ).run(id);
    } else {
      const lat = Number(args.lat);
      const lng = Number(args.lng);
      if (
        !Number.isFinite(lat) ||
        lat < -90 ||
        lat > 90 ||
        !Number.isFinite(lng) ||
        lng < -180 ||
        lng > 180
      )
        throw fail(400, "That position is not valid.");
      if (row.status === "scheduled") {
        db.prepare(
          "UPDATE quotes SET driver_lat = ?, driver_lng = ?, driver_location_at = ?, status = 'en_route' WHERE id = ?"
        ).run(lat, lng, Date.now(), id);
      } else {
        db.prepare(
          "UPDATE quotes SET driver_lat = ?, driver_lng = ?, driver_location_at = ? WHERE id = ?"
        ).run(lat, lng, Date.now(), id);
      }
    }
    return { ok: true };
  },
};

const OWNER_ACTIONS = new Set([
  "listquotes",
  "updatequote",
  "updateblock",
  "setpaymentlink",
  "deletepaymentlink",
  "updatedriverlocation",
]);

function ownerAuthorized(req, args) {
  if (!OWNER_PASSWORD) return true;
  const header = req.headers["x-owner-password"];
  if (header && header === OWNER_PASSWORD) return true;
  if (args && typeof args.ownerPassword === "string" && args.ownerPassword === OWNER_PASSWORD)
    return true;
  const auth = req.headers.authorization || "";
  if (auth.startsWith("Basic ")) {
    const decoded = Buffer.from(auth.slice(6), "base64").toString("utf8");
    const pass = decoded.slice(decoded.indexOf(":") + 1);
    if (pass === OWNER_PASSWORD) return true;
  }
  return false;
}

// ---------------------------------------------------------------- dispatch app

const DISPATCH_STATUSES = [
  "not_started",
  "started",
  "arrived",
  "loaded",
  "dump_done",
  "completed",
];
const dispatchSessions = new Map(); // token -> expiresAt (ms)

function dispatchConfigured() {
  return Boolean(DISPATCH_PASSWORD);
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function dispatchAuthed(req) {
  if (!dispatchConfigured()) return false;
  const header = req.headers["x-dispatch-password"];
  if (header && header === DISPATCH_PASSWORD) return true;
  const token = parseCookies(req).h4m_dispatch;
  if (token && dispatchSessions.has(token)) {
    if (dispatchSessions.get(token) > Date.now()) return true;
    dispatchSessions.delete(token);
  }
  return false;
}

function rowToDispatchJob(r) {
  const photos = db
    .prepare("SELECT filename FROM dispatch_photos WHERE job_id = ? ORDER BY id ASC")
    .all(r.id)
    .map((p) => p.filename);
  return {
    id: r.id,
    customer: r.customer,
    phone: r.phone,
    service: r.service,
    address: r.address,
    date: r.date,
    window_slot: r.window_slot,
    items: r.items,
    price: r.price,
    disposal: Boolean(r.disposal),
    driver_id: r.driver_id,
    status: r.status,
    t_started: r.t_started,
    t_arrived: r.t_arrived,
    t_loaded: r.t_loaded,
    t_dump_done: r.t_dump_done,
    t_completed: r.t_completed,
    photo_count: r.photo_count,
    photos,
    signature: Boolean(r.signature),
    source: r.source,
    source_quote_id: r.source_quote_id,
    source_quote_ref: r.source_quote_id ? referenceFor(r.source_quote_id) : null,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

function getDispatchJob(id) {
  const row = db.prepare("SELECT * FROM dispatch_jobs WHERE id = ?").get(id);
  return row ? rowToDispatchJob(row) : null;
}

function readJsonBody(req, limit = 8_000_000) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > limit) {
        reject(fail(413, "That upload is too large."));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(fail(400, "Request body was not valid JSON."));
      }
    });
    req.on("error", reject);
  });
}

function saveDataUrlImage(dataUrl, prefix) {
  const m = /^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i.exec(String(dataUrl || ""));
  if (!m) throw fail(400, "That file is not an image we can store.");
  const ext = m[1].toLowerCase() === "jpeg" ? "jpg" : m[1].toLowerCase();
  const buf = Buffer.from(m[2], "base64");
  if (buf.length > 6_000_000) throw fail(413, "That image is too large.");
  const filename = `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.${ext}`;
  fs.writeFileSync(path.join(PHOTOS_DIR, filename), buf);
  return filename;
}

// Handles every /dispatch* request. Returns true when it responded.
async function handleDispatch(req, res, url) {
  const p = url.pathname;

  // Login / logout (JSON).
  if (p === "/dispatch/login" && req.method === "POST") {
    if (!dispatchConfigured())
      return sendJson(res, 503, { error: "Dispatch is not configured yet." }), true;
    const body = await readJsonBody(req, 10_000);
    if (String(body.password || "") !== DISPATCH_PASSWORD)
      return sendJson(res, 401, { error: "That password is not right." }), true;
    const token = crypto.randomBytes(24).toString("hex");
    dispatchSessions.set(token, Date.now() + 30 * 24 * 3600 * 1000);
    const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
    return (
      sendJson(res, 200, { ok: true }, {
        "set-cookie": `h4m_dispatch=${token}; HttpOnly; Path=/dispatch; Max-Age=${30 * 24 * 3600}; SameSite=Lax${secure}`,
      }),
      true
    );
  }
  if (p === "/dispatch/logout" && req.method === "POST") {
    const token = parseCookies(req).h4m_dispatch;
    if (token) dispatchSessions.delete(token);
    return (
      sendJson(res, 200, { ok: true }, {
        "set-cookie": "h4m_dispatch=; HttpOnly; Path=/dispatch; Max-Age=0; SameSite=Lax",
      }),
      true
    );
  }

  // JSON API.
  if (p.startsWith("/dispatch/api/")) {
    if (!dispatchAuthed(req)) {
      return (
        sendJson(res, 401, {
          error: dispatchConfigured()
            ? "Dispatch login required."
            : "Dispatch is not configured yet.",
          configured: dispatchConfigured(),
        }),
        true
      );
    }
    try {
      if (p === "/dispatch/api/state" && req.method === "GET") {
        const drivers = db
          .prepare("SELECT * FROM dispatch_drivers WHERE active = 1 ORDER BY id ASC")
          .all();
        const jobs = db
          .prepare("SELECT * FROM dispatch_jobs ORDER BY id ASC")
          .all()
          .map(rowToDispatchJob);
        return sendJson(res, 200, { drivers, jobs, today: todayInLA(), slots: SLOTS }), true;
      }

      if (p === "/dispatch/api/jobs" && req.method === "POST") {
        const a = await readJsonBody(req, 100_000);
        const customer = String(a.customer ?? "").trim();
        if (!customer) throw fail(400, "Add the customer name.");
        const date = a.date ? String(a.date) : null;
        if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date))
          throw fail(400, "Date must be YYYY-MM-DD.");
        const windowSlot = a.windowSlot ? String(a.windowSlot) : null;
        if (windowSlot && !SLOTS.some((s) => s.slot === windowSlot))
          throw fail(400, `Unknown window slot: ${windowSlot}`);
        const now = Date.now();
        const info = db
          .prepare(
            `INSERT INTO dispatch_jobs (customer, phone, service, address, date,
               window_slot, items, price, disposal, driver_id, source, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?)`
          )
          .run(
            customer,
            String(a.phone ?? ""),
            String(a.service ?? ""),
            String(a.address ?? ""),
            date,
            windowSlot,
            String(a.items ?? ""),
            a.price == null || a.price === "" ? null : Number(a.price),
            a.disposal ? 1 : 0,
            a.driverId ? Number(a.driverId) : null,
            now,
            now
          );
        return sendJson(res, 200, { job: getDispatchJob(Number(info.lastInsertRowid)) }), true;
      }

      const jobMatch = /^\/dispatch\/api\/jobs\/(\d+)\/(assign|status|undo|photo|signature)$/.exec(p);
      if (jobMatch && req.method === "POST") {
        const jobId = Number(jobMatch[1]);
        const row = db.prepare("SELECT * FROM dispatch_jobs WHERE id = ?").get(jobId);
        if (!row) throw fail(404, "That job no longer exists.");
        const a = await readJsonBody(req);
        const now = Date.now();
        if (jobMatch[2] === "assign") {
          db.prepare("UPDATE dispatch_jobs SET driver_id = ?, updated_at = ? WHERE id = ?")
            .run(a.driverId ? Number(a.driverId) : null, now, jobId);
        } else if (jobMatch[2] === "status") {
          const status = String(a.status || "");
          if (!DISPATCH_STATUSES.includes(status))
            throw fail(400, `Unknown status: ${status}`);
          if (status === "completed" && !(row.photo_count >= 1 && row.signature === 1))
            throw fail(
              400,
              "A job can't be completed until at least one confirmation photo and a signature are recorded."
            );
          db.prepare(
            `UPDATE dispatch_jobs SET status = ?, t_${status} = ?, updated_at = ? WHERE id = ?`
          ).run(status, now, now, jobId);
        } else if (jobMatch[2] === "undo") {
          const idx = DISPATCH_STATUSES.indexOf(row.status);
          if (idx <= 0) throw fail(400, "This job is already at the first step.");
          const prev = DISPATCH_STATUSES[idx - 1];
          db.prepare(
            `UPDATE dispatch_jobs SET status = ?, t_${row.status} = NULL, updated_at = ? WHERE id = ?`
          ).run(prev, now, jobId);
        } else if (jobMatch[2] === "photo") {
          const filename = saveDataUrlImage(a.dataUrl, `job-${jobId}`);
          db.prepare(
            "INSERT INTO dispatch_photos (job_id, filename, created_at) VALUES (?, ?, ?)"
          ).run(jobId, filename, now);
          db.prepare(
            "UPDATE dispatch_jobs SET photo_count = photo_count + 1, updated_at = ? WHERE id = ?"
          ).run(now, jobId);
        } else if (jobMatch[2] === "signature") {
          const filename = saveDataUrlImage(a.dataUrl, `job-${jobId}-sig`);
          db.prepare(
            "UPDATE dispatch_jobs SET signature = 1, signature_file = ?, updated_at = ? WHERE id = ?"
          ).run(filename, now, jobId);
        }
        return sendJson(res, 200, { job: getDispatchJob(jobId) }), true;
      }

      // Website queue: booked/scheduled quotes + import (deduped).
      if (p === "/dispatch/api/queue" && req.method === "GET") {
        const rows = db
          .prepare(
            "SELECT * FROM quotes WHERE status IN ('scheduled', 'booked') ORDER BY id DESC"
          )
          .all();
        const quotes = rows.map((r) => {
          const q = rowToQuote(r);
          const imported = db
            .prepare("SELECT id FROM dispatch_jobs WHERE source_quote_id = ?")
            .get(r.id);
          return { ...q, imported: Boolean(imported) };
        });
        return sendJson(res, 200, { quotes }), true;
      }
      if (p === "/dispatch/api/import" && req.method === "POST") {
        const a = await readJsonBody(req, 10_000);
        const quoteId = Number(a.quoteId);
        const q = db.prepare("SELECT * FROM quotes WHERE id = ?").get(quoteId);
        if (!q) throw fail(404, "That quote no longer exists.");
        const existing = db
          .prepare("SELECT * FROM dispatch_jobs WHERE source_quote_id = ?")
          .get(quoteId);
        if (existing)
          return sendJson(res, 200, { job: rowToDispatchJob(existing), duplicate: true }), true;
        const address = [q.street, q.city, q.state, q.zip]
          .filter((x) => String(x || "").trim())
          .join(", ");
        const now = Date.now();
        const info = db
          .prepare(
            `INSERT INTO dispatch_jobs (customer, phone, service, address, date,
               window_slot, items, price, disposal, driver_id, source,
               source_quote_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 'website', ?, ?, ?)`
          )
          .run(
            q.name,
            q.phone || "",
            q.service || q.kind || "",
            address,
            q.window_date || null,
            q.window_slot || null,
            q.description || "",
            q.estimate_total != null ? q.estimate_total : q.payment_amount,
            quoteId,
            now,
            now
          );
        return (
          sendJson(res, 200, { job: getDispatchJob(Number(info.lastInsertRowid)), duplicate: false }),
          true
        );
      }

      return sendJson(res, 404, { error: "Unknown dispatch endpoint." }), true;
    } catch (err) {
      return (
        sendJson(res, err.status || 500, {
          error: err.status ? err.message : "Something went wrong. Please try again.",
        }),
        true
      );
    }
  }

  // Stored job photos (login required).
  if (p.startsWith("/dispatch/photos/")) {
    if (!dispatchAuthed(req)) return sendJson(res, 401, { error: "Dispatch login required." }), true;
    const name = path.basename(decodeURIComponent(p.slice("/dispatch/photos/".length)));
    const file = path.join(PHOTOS_DIR, name);
    if (!fs.existsSync(file)) return sendJson(res, 404, { error: "Photo not found." }), true;
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
    return true;
  }

  // Static PWA shell + assets under /dispatch (public, so the login page
  // and install assets load; data stays behind the API gate above).
  if (p === "/dispatch" || p.startsWith("/dispatch/")) {
    if (req.method !== "GET" && req.method !== "HEAD")
      return sendJson(res, 405, { error: "Method not allowed" }), true;
    const DISPATCH_DIR = path.join(PUBLIC_DIR, "dispatch");
    let filePath = path.join(DISPATCH_DIR, decodeURIComponent(p.slice("/dispatch".length)));
    if (!filePath.startsWith(DISPATCH_DIR)) return sendJson(res, 403, { error: "Forbidden" }), true;
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory())
      filePath = path.join(DISPATCH_DIR, "index.html");
    const ext = path.extname(filePath).toLowerCase();
    const type =
      ext === ".webmanifest" ? "application/manifest+json" : MIME[ext] || "application/octet-stream";
    res.writeHead(200, { "content-type": type });
    if (req.method === "HEAD") return res.end(), true;
    fs.createReadStream(filePath).pipe(res);
    return true;
  }

  return false;
}

// ---------------------------------------------------------------- http

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".json": "application/json",
};

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (url.pathname === "/healthz") {
    return sendJson(res, 200, { ok: true });
  }

  // Hosted Dispatch PWA (/dispatch, /dispatch/api/*, photos, login).
  if (url.pathname === "/dispatch" || url.pathname.startsWith("/dispatch/")) {
    try {
      if (await handleDispatch(req, res, url)) return;
    } catch (err) {
      return sendJson(res, err.status || 500, {
        error: err.status ? err.message : "Something went wrong. Please try again.",
      });
    }
  }

  // Read-only queue sync for the Haul4MeNow Dispatch app import.
  // Requires the SYNC_TOKEN env var, sent as the `x-sync-token` header;
  // when SYNC_TOKEN is unset the endpoint is closed (always 401).
  if (url.pathname === "/sync/quotes") {
    if (req.method !== "GET") return sendJson(res, 405, { error: "GET only" });
    const token = req.headers["x-sync-token"];
    if (!SYNC_TOKEN || !token || token !== SYNC_TOKEN) {
      return sendJson(res, 401, { error: "Sync token required." });
    }
    const rows = db.prepare("SELECT * FROM quotes ORDER BY id ASC").all();
    return sendJson(res, 200, { quotes: rows.map(rowToQuote) });
  }

  if (url.pathname === "/actions" || url.pathname.endsWith("/actions")) {
    if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" });
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > 1_000_000) req.destroy();
    });
    req.on("end", async () => {
      let parsed;
      try {
        parsed = JSON.parse(body || "{}");
      } catch {
        return sendJson(res, 400, { error: "Request body was not valid JSON." });
      }
      const actionName = String(parsed.action || "").toLowerCase();
      const args = parsed.args && typeof parsed.args === "object" ? parsed.args : {};
      const fn = actions[actionName];
      if (!fn) return sendJson(res, 404, { error: `Unknown action: ${parsed.action}` });
      if (OWNER_ACTIONS.has(actionName) && !ownerAuthorized(req, args)) {
        return sendJson(
          res,
          401,
          { error: "Owner login required for the queue." },
          { "www-authenticate": 'Basic realm="Haul4MeNow owner queue"' }
        );
      }
      try {
        // Awaited: most actions are synchronous (awaiting a plain
        // value is a no-op); updateQuote is async since v18 because
        // it may talk to the Stripe API.
        const data = await fn(args);
        return sendJson(res, 200, { data });
      } catch (err) {
        return sendJson(res, err.status || 500, {
          error: err.status ? err.message : "Something went wrong. Please try again.",
        });
      }
    });
    return;
  }

  // Customer order app: /order is an installable PWA served from
  // ./public/order (its own files under /order/ are served by the static
  // handler below; only the bare path needs this explicit route).
  if (
    (url.pathname === "/order" || url.pathname === "/order/") &&
    (req.method === "GET" || req.method === "HEAD")
  ) {
    const orderPage = path.join(PUBLIC_DIR, "order", "index.html");
    if (fs.existsSync(orderPage)) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (req.method === "HEAD") return res.end();
      return fs.createReadStream(orderPage).pipe(res);
    }
  }

  // Static frontend, SPA fallback to index.html.
  if (req.method !== "GET" && req.method !== "HEAD") {
    return sendJson(res, 405, { error: "Method not allowed" });
  }
  let filePath = path.join(PUBLIC_DIR, decodeURIComponent(url.pathname));
  if (!filePath.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: "Forbidden" });
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(PUBLIC_DIR, "index.html");
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream" });
  if (req.method === "HEAD") return res.end();
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, () => {
  console.log(`Haul4MeNow server listening on :${PORT}`);
  console.log(`SQLite DB: ${DB_PATH}`);
  if (!OWNER_PASSWORD)
    console.warn(
      "WARNING: OWNER_PASSWORD is not set — owner queue actions are UNPROTECTED. Set it before going live."
    );
});
