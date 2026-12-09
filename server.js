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
// setPaymentLink, deletePaymentLink) require the OWNER_PASSWORD env var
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

"use strict";

const http = require("node:http");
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
const STRIPE_ACCOUNT_NAME = process.env.STRIPE_ACCOUNT_NAME || "Haul4MeNow";
const STRIPE_LIVEMODE = String(process.env.STRIPE_LIVEMODE || "false") === "true";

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
`);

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

// ---------------------------------------------------------------- helpers

const SLOTS = [
  { slot: "8-12", label: "8 AM–12 PM" },
  { slot: "12-4", label: "12–4 PM" },
  { slot: "4-8", label: "4–8 PM" },
];
const QUOTE_STATUSES = ["new", "contacted", "scheduled", "completed", "archived"];
const PAYMENT_STATUSES = ["unpaid", "link_sent", "paid", "refunded", "waived"];

function fail(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function referenceFor(id) {
  return `H4M-${String(id).padStart(4, "0")}`;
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
    paymentRef: r.payment_ref,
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
    const info = db
      .prepare(
        `INSERT INTO quotes (kind, name, phone, email, street, city, state, zip,
           service, customer_type, description, window_date, window_slot,
           load_size, material, estimate_low, estimate_high, estimate_total,
           payment_amount, payment_link_url, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
        Date.now()
      );
    const id = Number(info.lastInsertRowid);
    return {
      id,
      reference: referenceFor(id),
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
    const info = db
      .prepare(
        `INSERT INTO quotes (kind, name, phone, email, street, city, state, zip,
           service, customer_type, description, window_date, window_slot,
           load_size, material, estimate_low, estimate_high, estimate_total,
           payment_amount, payment_link_url, created_at)
         VALUES ('quote', ?, ?, ?, '', '', '', '', ?, 'PARTNER', ?, NULL, NULL,
           NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?)`
      )
      .run(
        contactName,
        String(args.contactPhone ?? ""),
        contactEmail,
        `partner-${String(args.programType ?? "")}`,
        description,
        Date.now()
      );
    const id = Number(info.lastInsertRowid);
    return { id, reference: referenceFor(id) };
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

  // 3. Owner queue: all requests/orders, newest first, counts per status.
  listquotes(args) {
    const status = String(args.status ?? "all");
    const rows =
      status === "all" || !QUOTE_STATUSES.includes(status)
        ? db.prepare("SELECT * FROM quotes ORDER BY id DESC").all()
        : db
            .prepare("SELECT * FROM quotes WHERE status = ? ORDER BY id DESC")
            .all(status);
    const counts = { new: 0, contacted: 0, scheduled: 0, completed: 0, archived: 0, all: 0 };
    for (const r of db.prepare("SELECT status, COUNT(*) AS n FROM quotes GROUP BY status").all()) {
      counts[r.status] = Number(r.n);
      counts.all += Number(r.n);
    }
    return { quotes: rows.map(rowToQuote), counts };
  },

  // 4. Update one queue entry (partial fields).
  updatequote(args) {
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
};

const OWNER_ACTIONS = new Set([
  "listquotes",
  "updatequote",
  "updateblock",
  "setpaymentlink",
  "deletepaymentlink",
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

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (url.pathname === "/healthz") {
    return sendJson(res, 200, { ok: true });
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
    req.on("end", () => {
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
        const data = fn(args);
        return sendJson(res, 200, { data });
      } catch (err) {
        return sendJson(res, err.status || 500, {
          error: err.status ? err.message : "Something went wrong. Please try again.",
        });
      }
    });
    return;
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
