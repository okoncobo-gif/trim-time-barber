// Booking rules, access control, scheduled jobs, SMS and password resets.
//
// Nothing here is specific to one barbershop: the shop's name, tagline, phone,
// address, services and policies are settings the admin edits. Each starts
// from an environment variable (SHOP_NAME, SHOP_LEGAL_NAME, SHOP_TAGLINE,
// SHOP_PHONE, SHOP_ADDRESS, SHOP_SERVICES separated by ";"), so the same code
// can run another shop with just its own settings. SHOP_LEGAL_NAME is the
// registered business that sends the texts (the one registered with the
// texting provider), when that isn't the shop itself.
//
// Everything here takes a Db (server/db.ts): PostgreSQL in production,
// SQLite in development and tests. All functions are async.
//
// SMS: business logic only *queues* messages in the `messages` table.
// deliverQueued() sends them (Twilio when configured, otherwise they are
// logged as 'not_sent' so the admin can still see what would have gone out).
//
// Several app instances may run at once on Cloud Run, so every "do this once"
// step (warnings, reminders, auto-approval, sending a text, using a reset
// link) first claims its row with a conditional UPDATE and only acts if the
// claim succeeded.

import crypto from "node:crypto";
import type { Db } from "./db.ts";
import { DEFAULT_SHOP_POLICIES, policyPages, renderPolicyHtml, type PolicyPage } from "./policies.ts";
import { UniqueViolation } from "./db.ts";

export { UniqueViolation };

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type Role = "admin" | "barber";
export interface SessionUser {
  role: Role;
  barber_id: number | null;
  name: string;
}

// Every bookable start time (shop-local). Which ones a customer can pick
// depends on the barber's weekly hours (normal) and the premium window.
export const TIME_SLOTS = [
  "07:00", "08:00", "09:00", "10:00", "11:00", "12:00", "13:00",
  "14:00", "15:00", "16:00", "17:00", "18:00", "19:00", "20:00",
];

// Default weekly hours for a barber: weekday (0 = Sunday) → { start, end }
// or null (day off). Slots start at or after `start` and before `end`.
export type DayHours = { start: string; end: string } | null;
export type WeeklySchedule = Record<string, DayHours>;
const NINE_TO_SEVEN = { start: "09:00", end: "19:00" };
export const DEFAULT_SCHEDULE: WeeklySchedule = {
  "0": null, "1": null, "2": NINE_TO_SEVEN, "3": NINE_TO_SEVEN, "4": NINE_TO_SEVEN, "5": NINE_TO_SEVEN, "6": NINE_TO_SEVEN,
};
const DEFAULT_MAX_DAYS_AHEAD = 30;
const SUNDAY = 0;

// Defaults for business-rule settings (stored in the settings table so they
// can be changed without a code change).
export const DEFAULT_SETTINGS: Record<string, string> = {
  opening_hours: "Tue — Sat, 9:00 AM - 7:00 PM",
  approval_mode: "manual",        // 'manual' = barber/admin approves; 'auto' = confirmed on booking
  cancel_cutoff_hours: "2",       // customers can cancel up to this many hours before
  min_lead_hours: "1",            // bookings must be made at least this many hours ahead
  approval_deadline_hours: "1",   // unapproved bookings are auto-approved this many hours before
  approval_warning_hours: "3",    // barber + admin are warned this many hours before if still unapproved
  attendance_window_hours: "24",  // customers confirm they're still coming within this window
  timezone: "America/Chicago",    // shop time zone; appointment date/time are in this zone
  admin_phone: "",                // where admin SMS warnings go (optional)
  admin_email: "",                // where the admin's password reset link goes (optional)
  premium_fee: "25",              // flat premium charge in USD, paid at the shop
  premium_start: "07:00",         // premium requests can start from…
  premium_end: "21:00",           // …until (exclusive) this time, outside the barber's normal hours
  shop_name: "",                  // shown on the site, in emails and texts; empty = SHOP_NAME, else "Barbershop"
  shop_sms_name: "",              // shorter name to start texts with; empty = shop_name
  shop_legal_name: "",            // registered business that sends the texts, if not the shop itself (optional)
  shop_legal_email: "",           // that business's contact email, shown on the Terms page (optional)
  shop_tagline: "",               // line under the name on the booking page (optional)
  shop_phone: "",                 // shown on the site (optional)
  shop_address: "",               // shown on the site (optional)
  shop_services: "",              // one service per line, shown on the booking page (optional)
  shop_policies: "",              // shop policies page; empty = the starter policies in policies.ts
};

// Settings anyone may read.
const PUBLIC_SETTINGS = [
  "opening_hours", "approval_mode", "cancel_cutoff_hours", "min_lead_hours",
  "approval_deadline_hours", "approval_warning_hours", "attendance_window_hours", "timezone",
  "premium_fee", "premium_start", "premium_end",
  "shop_name", "shop_tagline", "shop_phone", "shop_address", "shop_services", "shop_legal_name", "shop_legal_email",
];
// Settings the admin may change from the UI.
const EDITABLE_SETTINGS = [
  "opening_hours", "approval_mode", "admin_phone", "admin_email", "premium_fee",
  "shop_name", "shop_sms_name", "shop_legal_name", "shop_legal_email", "shop_tagline", "shop_phone", "shop_address", "shop_services", "shop_policies",
];
// Shop details that may be left empty (then the environment's value, or the default, is used).
const OPTIONAL_SETTINGS = ["shop_name", "shop_sms_name", "shop_legal_name", "shop_legal_email", "shop_tagline", "shop_phone", "shop_address", "shop_services", "shop_policies"];
const SHOP_LIMITS: Record<string, number> = {
  shop_name: 60, shop_sms_name: 30, shop_legal_name: 100, shop_legal_email: 254, shop_tagline: 160, shop_phone: 30, shop_address: 200,
  shop_services: 2000, shop_policies: 10000,
};

// Until the admin sets a password (in Settings, or with ADMIN_PASSWORD_HASH
// below), the admin signs in with ADMIN_PASSWORD (Cloud Run setting) or, if
// that isn't set, "admin" (TT-019).
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "admin";
// A stored password looks like "<32 hex salt>:<64 hex scrypt hash>".
const PASSWORD_HASH_FORMAT = /^[0-9a-f]{32}:[0-9a-f]{64}$/;
const SESSION_HOURS = 12;
const RESET_LINK_MINUTES = 60;
const RESETS_PER_HOUR = 3;
const HOUR = 3_600_000;
const SETTINGS_CACHE_MS = 5_000;

// ---------------------------------------------------------------- schema

export async function initDb(db: Db) {
  const pg = db.dialect === "postgres";
  const id = pg ? "SERIAL PRIMARY KEY" : "INTEGER PRIMARY KEY AUTOINCREMENT";
  const nowText = pg ? "to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')" : "CURRENT_TIMESTAMP";

  await db.exec(`
    CREATE TABLE IF NOT EXISTS barbers (
      id ${id},
      name TEXT NOT NULL,
      specialty TEXT NOT NULL DEFAULT 'General'
    );

    CREATE TABLE IF NOT EXISTS appointments (
      id ${id},
      customer_name TEXT NOT NULL,
      customer_phone TEXT NOT NULL,
      date TEXT NOT NULL,
      time TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      barber_id INTEGER REFERENCES barbers(id) ON DELETE SET NULL,
      created_at TEXT DEFAULT (${nowText})
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id ${id},
      created_at TEXT DEFAULT (${nowText}),
      appointment_id INTEGER,
      kind TEXT NOT NULL,
      to_role TEXT NOT NULL,          -- 'customer' | 'barber' | 'admin'
      to_phone TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued', -- queued | sending | sent | not_sent | failed
      error TEXT
    );

    CREATE TABLE IF NOT EXISTS time_off (
      id ${id},
      barber_id INTEGER NOT NULL,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      note TEXT
    );

    CREATE TABLE IF NOT EXISTS password_resets (
      id ${id},
      role TEXT NOT NULL,             -- 'admin' | 'barber'
      barber_id INTEGER,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,       -- ISO time
      used_at TEXT,
      created_at TEXT NOT NULL
    );

    -- Staff sessions ended with Sign out. Kept until the session would have
    -- expired anyway, so a copied or left-behind token can't be used again.
    CREATE TABLE IF NOT EXISTS signed_out_sessions (
      token_hash TEXT PRIMARY KEY,
      expires_at TEXT NOT NULL        -- ISO time
    );
  `);

  // Columns added after the first release: add them to existing databases.
  await addColumnIfMissing(db, "barbers", "password_hash", "TEXT");
  await addColumnIfMissing(db, "barbers", "phone", "TEXT");
  await addColumnIfMissing(db, "barbers", "email", "TEXT");                     // for password reset links
  await addColumnIfMissing(db, "barbers", "schedule", "TEXT");                  // JSON WeeklySchedule; NULL = default
  await addColumnIfMissing(db, "barbers", "max_days_ahead", "INTEGER");         // NULL = default (30)
  await addColumnIfMissing(db, "barbers", "accepts_premium", "INTEGER DEFAULT 0");
  await addColumnIfMissing(db, "barbers", "premium_days", "TEXT");              // TT-047: JSON weekdays off open for premium; NULL = Sunday only
  await addColumnIfMissing(db, "barbers", "calendar_token", "TEXT");            // secret in the barber's calendar link; NULL = none yet
  await addColumnIfMissing(db, "appointments", "ref", "TEXT");
  await addColumnIfMissing(db, "appointments", "cancelled_by", "TEXT");
  await addColumnIfMissing(db, "appointments", "approved_by", "TEXT");          // 'barber' | 'admin' | 'auto' | 'deadline'
  await addColumnIfMissing(db, "appointments", "customer_confirmed_at", "TEXT"); // customer said they're still coming
  await addColumnIfMissing(db, "appointments", "reminder_sent_at", "TEXT");      // attendance reminder SMS queued
  await addColumnIfMissing(db, "appointments", "warning_sent_at", "TEXT");       // 'still unapproved' warning queued
  await addColumnIfMissing(db, "appointments", "premium", "INTEGER DEFAULT 0");  // outside normal hours
  await addColumnIfMissing(db, "appointments", "premium_fee", "TEXT");           // fee quoted when booked
  await addColumnIfMissing(db, "appointments", "customer_nudged_at", "TEXT");    // 'text your barber' reminder queued
  // Customer agreed to get texts about this booking. Bookings made before the
  // form asked are treated as agreed, since that form said they'd be texted.
  await addColumnIfMissing(db, "appointments", "sms_consent", "INTEGER DEFAULT 1");
  await addColumnIfMissing(db, "messages", "sending_at", "TEXT");                // when a send started (to spot interrupted sends)

  for (const row of await db.all("SELECT id FROM appointments WHERE ref IS NULL")) {
    await db.run("UPDATE appointments SET ref = ? WHERE id = ?", await newRef(db), row.id);
  }
  await db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_appointments_ref ON appointments(ref)");
  await db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_barbers_calendar_token ON barbers(calendar_token)");
  // TT-004: one active booking per barber per slot, enforced by the database
  // so two people booking at the same moment can't both get the slot.
  try {
    await db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_appointments_active_slot
      ON appointments(barber_id, date, time) WHERE status <> 'cancelled'`);
  } catch (err) {
    console.warn("Could not add the double-booking index (existing double bookings?)", err);
  }

  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    await db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING", key, value);
  }
  await db.run("INSERT INTO settings (key, value) VALUES ('session_secret', ?) ON CONFLICT (key) DO NOTHING",
    crypto.randomBytes(32).toString("hex"));
  await applyAdminPasswordHash(db, process.env.ADMIN_PASSWORD_HASH);

  // Sample barbers are added only for development and tests (SEED_SAMPLE_BARBERS=1).
  // A real shop starts with none, and the samples earlier versions added are
  // removed if nobody has touched them (no login, phone, email, hours or bookings).
  if (process.env.SEED_SAMPLE_BARBERS === "1") {
    const fresh = await db.run("INSERT INTO settings (key, value) VALUES ('seeded', '1') ON CONFLICT (key) DO NOTHING");
    if (fresh.changes === 1 && Number((await db.get("SELECT COUNT(*) AS n FROM barbers")).n) === 0) {
      for (const [name, specialty] of SAMPLE_BARBERS) {
        await db.run("INSERT INTO barbers (name, specialty) VALUES (?, ?)", name, specialty);
      }
    }
  } else {
    for (const [name, specialty] of SAMPLE_BARBERS) {
      await db.run(`DELETE FROM barbers WHERE name = ? AND specialty = ?
        AND password_hash IS NULL AND phone IS NULL AND email IS NULL AND schedule IS NULL AND max_days_ahead IS NULL
        AND COALESCE(accepts_premium, 0) = 0 AND premium_days IS NULL
        AND NOT EXISTS (SELECT 1 FROM appointments a WHERE a.barber_id = barbers.id)
        AND NOT EXISTS (SELECT 1 FROM time_off t WHERE t.barber_id = barbers.id)`, name, specialty);
    }
  }
  db.settingsCache = undefined;
}

// Setting or resetting the admin password from Google Cloud, without email:
// ADMIN_PASSWORD_HASH holds a hash (never the password itself) made in Cloud
// Shell (docs/LAUNCH-SETUP.md, "Admin password"). When the app starts with a
// value it hasn't used before, that becomes the admin password and every
// admin session is signed out. The same value isn't applied twice, so a later
// change in Settings stays in place across restarts and deploys.
export async function applyAdminPasswordHash(db: Db, value: string | undefined) {
  const hash = value?.trim();
  if (!hash) return;
  if (!PASSWORD_HASH_FORMAT.test(hash)) {
    console.error("ADMIN_PASSWORD_HASH doesn't look like a password hash, so it was ignored. Make it again with the command in docs/LAUNCH-SETUP.md.");
    return;
  }
  db.settingsCache = undefined;
  if ((await setting(db, "admin_password_hash_applied")) === hash) return;
  await saveSetting(db, "admin_password_hash", hash);
  await saveSetting(db, "admin_password_hash_applied", hash);
  console.log("Admin password: set from ADMIN_PASSWORD_HASH. Admin sessions made with the old password are signed out.");
}

const SAMPLE_BARBERS = [["Marcus", "Fades & Tapers"], ["Devon", "Classic Cuts"], ["Jay", "Beard Grooming"]];

async function addColumnIfMissing(db: Db, table: string, column: string, type: string) {
  if (db.dialect === "postgres") {
    await db.exec(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} ${type}`);
    return;
  }
  const cols = (await db.all(`PRAGMA table_info(${table})`)).map((c: any) => c.name);
  if (!cols.includes(column)) await db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}

const REF_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
async function newRef(db: Db): Promise<string> {
  for (;;) {
    let ref = "";
    for (let i = 0; i < 6; i++) ref += REF_ALPHABET[crypto.randomInt(REF_ALPHABET.length)];
    if (!(await db.get("SELECT 1 AS x FROM appointments WHERE ref = ?", ref))) return ref;
  }
}

// ---------------------------------------------------------------- settings

async function allSettings(db: Db): Promise<Record<string, string>> {
  const cached = db.settingsCache;
  if (cached && Date.now() - cached.at < SETTINGS_CACHE_MS) return cached.values;
  const values: Record<string, string> = {};
  for (const row of await db.all("SELECT key, value FROM settings")) values[row.key] = row.value;
  db.settingsCache = { at: Date.now(), values };
  return values;
}

async function setting(db: Db, key: string): Promise<string> {
  return (await allSettings(db))[key] ?? DEFAULT_SETTINGS[key];
}
const num = async (db: Db, key: string) => Number(await setting(db, key));

async function saveSetting(db: Db, key: string, value: string) {
  await db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
  db.settingsCache = undefined;
}

// A shop detail: the admin's setting, else its environment variable
// (shop_tagline → SHOP_TAGLINE; SHOP_SERVICES separated by ";").
async function shopSetting(db: Db, key: string): Promise<string> {
  const saved = await setting(db, key);
  if (saved) return saved;
  const env = process.env[key.toUpperCase()]?.trim() ?? "";
  return key === "shop_services" ? env.split(";").map(x => x.trim()).filter(Boolean).join("\n") : env;
}

// The shop's name: the admin's setting, else SHOP_NAME, else "Barbershop".
export async function shopName(db: Db): Promise<string> {
  return (await shopSetting(db, "shop_name")) || "Barbershop";
}
const smsName = async (db: Db) => (await shopSetting(db, "shop_sms_name")) || shopName(db);

export async function getPublicSettings(db: Db): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const key of PUBLIC_SETTINGS) out[key] = key.startsWith("shop_") ? await shopSetting(db, key) : await setting(db, key);
  out.shop_name = await shopName(db);
  return out;
}

// Shop policies, SMS terms and privacy policy, filled in with the shop's details.
// Until the shop's name is set, the pages say so instead of naming a generic
// "Barbershop", so they can't be sent to a texting registration by mistake.
export async function getPolicies(db: Db) {
  const values = { ...(await getPublicSettings(db)) };
  const ready = !!(await shopSetting(db, "shop_name"));
  return { shop_name: values.shop_name, ready, ...policyPages(values, await setting(db, "shop_policies")) };
}

// The same pages as whole HTML documents, for /terms, /policies, /sms-terms and /privacy.
export const POLICY_PAGES: PolicyPage[] = ["terms", "policies", "sms-terms", "privacy"];
export async function getPolicyHtml(db: Db, page: PolicyPage): Promise<string> {
  const p = await getPolicies(db);
  return renderPolicyHtml(page, p.shop_name, p, p.ready);
}

export async function getAdminSettings(db: Db, user: SessionUser | null): Promise<Record<string, string>> {
  requireAdmin(user);
  return {
    ...(await getPublicSettings(db)),
    admin_phone: await setting(db, "admin_phone"),
    admin_email: await setting(db, "admin_email"),
    shop_name_set: (await shopSetting(db, "shop_name")) ? "1" : "",
    shop_sms_name: await shopSetting(db, "shop_sms_name"),
    // What the admin edits: their own policies, or the starter set to change.
    shop_policies: (await setting(db, "shop_policies")) || DEFAULT_SHOP_POLICIES,
  };
}

export async function updateSetting(db: Db, user: SessionUser | null, key: string, value: unknown) {
  requireAdmin(user);
  if (!EDITABLE_SETTINGS.includes(key)) throw new HttpError(400, `Setting '${key}' cannot be changed`);
  if (typeof value !== "string") throw new HttpError(400, "Value is required");
  let v = key === "shop_services" || key === "shop_policies"
    ? value.replace(/\r\n/g, "\n").trim()
    : value.trim();
  if (key === "approval_mode" && !["auto", "manual"].includes(v)) {
    throw new HttpError(400, "approval_mode must be 'auto' or 'manual'");
  }
  if (key === "premium_fee" && !/^\d+(\.\d{1,2})?$/.test(v)) {
    throw new HttpError(400, "Premium fee must be an amount like 25 or 25.50");
  }
  if (key === "admin_phone") v = v ? cleanPhone(v) : "";
  else if (key === "admin_email") v = cleanOptionalEmail(v) ?? "";
  else if (key === "shop_phone") v = v ? cleanPhone(v) : "";
  else if (key === "shop_legal_email") v = cleanOptionalEmail(v) ?? "";
  else if (!v && !OPTIONAL_SETTINGS.includes(key)) throw new HttpError(400, "Value is required");
  if (key.startsWith("shop_") && v.length > SHOP_LIMITS[key]) throw new HttpError(400, "That's too long");
  if (key === "shop_services") v = v.split("\n").map(x => x.trim()).filter(Boolean).join("\n");
  // Saving the starter policies unchanged keeps following future updates to them.
  if (key === "shop_policies" && v === DEFAULT_SHOP_POLICIES.trim()) v = "";
  await saveSetting(db, key, v);
}

// ---------------------------------------------------------------- time

// Converts a shop-local date ("2026-11-10") and time ("14:00") into a UTC
// timestamp (ms), using the shop's time zone. The server runs in UTC.
export function appointmentStart(date: string, time: string, timeZone: string): number {
  const [y, mo, d] = date.split("-").map(Number);
  const [h, mi] = time.split(":").map(Number);
  const asUtc = Date.UTC(y, mo - 1, d, h, mi);
  let ts = asUtc - tzOffset(asUtc, timeZone);
  ts = asUtc - tzOffset(ts, timeZone); // second pass handles DST changes
  return ts;
}

function tzOffset(ts: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(ts));
  const p = (t: string) => Number(parts.find(x => x.type === t)!.value);
  const local = Date.UTC(p("year"), p("month") - 1, p("day"), p("hour"), p("minute"), p("second"));
  return local - Math.floor(ts / 1000) * 1000;
}

type When = { date: string; time: string };
const startIn = (tz: string, app: When) => appointmentStart(app.date, app.time, tz);
const hoursIn = (tz: string, app: When, now: number) => (startIn(tz, app) - now) / HOUR;
const hoursUntil = async (db: Db, app: When, now: number) => hoursIn(await setting(db, "timezone"), app, now);

// "Tue Nov 10, 2:00 PM"
function when(app: When): string {
  const [y, m, d] = app.date.split("-").map(Number);
  const day = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
  const h = Number(app.time.slice(0, 2));
  return `${day}, ${h % 12 || 12}:${app.time.slice(3)} ${h < 12 ? "AM" : "PM"}`;
}

const nowIso = (now: number) => new Date(now).toISOString();

// ---------------------------------------------------------------- SMS

const digits = (s: string) => s.replace(/\D/g, "");

// US numbers by default: 10 digits → +1XXXXXXXXXX.
export function toE164(phone: string): string {
  const d = digits(phone);
  if (phone.trim().startsWith("+")) return `+${d}`;
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith("1")) return `+${d}`;
  return `+${d}`;
}

const publicUrl = () => (process.env.PUBLIC_URL || "").replace(/\/$/, "");
// A link in texts that opens the customer's booking with no typing: the
// booking code plus a signature, so it works without the phone number but
// can't be guessed from a code alone.
async function bookingLinkSig(db: Db, app: { id: number; ref: string }) {
  return (await sign(db, `booking-link:${app.id}:${app.ref}`)).slice(0, 16);
}
export async function bookingLink(db: Db, app: { id: number; ref: string }): Promise<string> {
  return `${publicUrl()}/my-booking?b=${app.ref}-${await bookingLinkSig(db, app)}`;
}
// Where the reminder sends the customer to confirm.
async function confirmHint(db: Db, app: { id: number; ref: string }): Promise<string> {
  return publicUrl()
    ? `tap ${await bookingLink(db, app)}`
    : `open My Booking on our booking site and enter code ${app.ref}`;
}

// Where a cancelled customer can book again.
const rebookHint = () => publicUrl() ? `Book again anytime: ${publicUrl()}` : "Book again anytime on our booking site.";

// Every text starts with the shop's name (or its shorter name for texts).
// Customers get texts only if they agreed to them on the booking form.
async function queueSms(db: Db, appointmentId: number | null, kind: string, toRole: string, phone: string | null | undefined, body: string) {
  if (!phone) return;
  if (toRole === "customer" && appointmentId !== null) {
    const app = await db.get("SELECT sms_consent FROM appointments WHERE id = ?", appointmentId);
    if (app && !Number(app.sms_consent)) return;
  }
  await db.run("INSERT INTO messages (appointment_id, kind, to_role, to_phone, body) VALUES (?, ?, ?, ?, ?)",
    appointmentId, kind, toRole, toE164(phone), `${await smsName(db)}: ${body}`);
}

async function barberOf(db: Db, id: number | null): Promise<any> {
  return id === null || !Number.isFinite(id) ? undefined : db.get("SELECT * FROM barbers WHERE id = ?", id);
}

// " Your barber: Marcus, (555) 777-0001." — included in customer texts so they can reach the barber directly.
async function barberContact(db: Db, barberId: number | null): Promise<string> {
  const b = await barberOf(db, barberId);
  return b?.phone ? ` Your barber: ${b.name}, ${b.phone}.` : "";
}

export type SmsSender = (to: string, body: string) => Promise<void>;

// Sends queued messages. With no sender configured they're marked 'not_sent'
// (kept in the log so the admin can see them).
// A send still "sending" after this long was cut off (Cloud Run can pause or
// stop the app mid-send). It is tried once more, then marked failed.
const STUCK_SEND_MS = 10 * 60_000;
const RETRY_NOTE = "Retried after an interrupted send";

export async function deliverQueued(db: Db, sender: SmsSender | null, now = Date.now()) {
  const stuckBefore = nowIso(now - STUCK_SEND_MS);
  await db.run(`UPDATE messages SET status = 'failed', error = 'Interrupted while sending, twice; check Twilio before resending'
    WHERE status = 'sending' AND sending_at < ? AND error = ?`, stuckBefore, RETRY_NOTE);
  await db.run(`UPDATE messages SET status = 'queued', error = ?
    WHERE status = 'sending' AND sending_at < ? AND error IS NULL`, RETRY_NOTE, stuckBefore);
  // Sends cut off before send times were kept: shown as failed, not resent late.
  await db.run(`UPDATE messages SET status = 'failed', error = 'Interrupted while sending; not resent'
    WHERE status = 'sending' AND sending_at IS NULL`);
  const queued = await db.all("SELECT * FROM messages WHERE status = 'queued' ORDER BY id LIMIT 50");
  for (const m of queued) {
    if (!sender) {
      await db.run("UPDATE messages SET status = 'not_sent', error = 'SMS not configured' WHERE id = ? AND status = 'queued'", m.id);
      continue;
    }
    // Claim it first, so two app instances never send the same text.
    const claimed = await db.run("UPDATE messages SET status = 'sending', sending_at = ? WHERE id = ? AND status = 'queued'", nowIso(now), m.id);
    if (claimed.changes !== 1) continue;
    try {
      await sender(m.to_phone, m.body);
      await db.run("UPDATE messages SET status = 'sent', error = NULL WHERE id = ?", m.id);
    } catch (err) {
      await db.run("UPDATE messages SET status = 'failed', error = ? WHERE id = ?", String((err as Error)?.message ?? err).slice(0, 300), m.id);
    }
  }
}

export async function listMessages(db: Db, user: SessionUser | null) {
  requireAdmin(user);
  return db.all("SELECT * FROM messages ORDER BY id DESC LIMIT 100");
}

// ---------------------------------------------------------------- scheduled jobs

// Marks a "done once" column on a booking. True only for the caller that set it.
async function claim(db: Db, id: number, column: "warning_sent_at" | "reminder_sent_at" | "customer_nudged_at", now: number) {
  return (await db.run(`UPDATE appointments SET ${column} = ? WHERE id = ? AND ${column} IS NULL`, nowIso(now), id)).changes === 1;
}

// Runs time-based rules. Safe to call as often as you like, from any number
// of app instances (each step only acts once per booking). Called every
// minute, on API traffic, and by POST /api/jobs/run (for Cloud Scheduler).
export async function runDueJobs(db: Db, now = Date.now()) {
  const tz = await setting(db, "timezone");
  const deadline = await num(db, "approval_deadline_hours");
  const warnAt = await num(db, "approval_warning_hours");
  const window = await num(db, "attendance_window_hours");
  const adminPhone = await setting(db, "admin_phone");
  const result = { warned: 0, auto_approved: 0, reminded: 0, nudged: 0 };

  // Only bookings from yesterday on can still need anything.
  const since = addDays(shopTodayIn(tz, now), -1);
  const active = await db.all(`${SELECT_APPOINTMENTS} WHERE a.status <> 'cancelled' AND a.date >= ?`, since);
  for (const app of active) {
    const h = hoursIn(tz, app, now);

    if (app.status === "pending") {
      if (h <= deadline) {
        const barber = await barberOf(db, app.barber_id);
        const reach = barber?.phone ? `please text ${barber.name} directly at ${barber.phone}` : "please contact the shop";
        if (app.premium) {
          // Premium requests are never auto-approved: nudge the customer to contact the barber.
          if (!app.customer_nudged_at && h > 0 && await claim(db, app.id, "customer_nudged_at", now)) {
            await queueSms(db, app.id, "text_your_barber", "customer", app.customer_phone,
              `${app.barber_name} hasn't accepted your premium request for ${when(app)} yet — ${reach}.`);
            result.nudged++;
          }
          continue;
        }
        // Q6: nobody approved in time → approved by default, and the customer
        // is asked to text the barber, who hasn't personally confirmed.
        const approved = await db.run(
          "UPDATE appointments SET status = 'confirmed', approved_by = 'deadline', customer_nudged_at = ? WHERE id = ? AND status = 'pending'",
          h > 0 ? nowIso(now) : null, app.id);
        if (approved.changes !== 1) continue;
        result.auto_approved++;
        if (h > 0) {
          await queueSms(db, app.id, "text_your_barber", "customer", app.customer_phone,
            `Your appointment ${when(app)} with ${app.barber_name} is booked, but ${app.barber_name} hasn't confirmed personally — ${reach} to let them know you're coming.`);
          result.nudged++;
        }
        continue;
      }
      if (h <= warnAt && !app.warning_sent_at && await claim(db, app.id, "warning_sent_at", now)) {
        const body = app.premium
          ? `${app.customer_name}'s PREMIUM request ${when(app)}${app.barber_name ? ` with ${app.barber_name}` : ""} still needs approval. Premium requests are not auto-approved.`
          : `${app.customer_name}'s booking ${when(app)}${app.barber_name ? ` with ${app.barber_name}` : ""} still needs approval. It will be auto-approved ${deadline}h before.`;
        await queueSms(db, app.id, "approval_warning", "barber", (await barberOf(db, app.barber_id))?.phone, body);
        await queueSms(db, app.id, "approval_warning", "admin", adminPhone, body);
        result.warned++;
      }
    }

    if (app.status === "confirmed" && !app.customer_confirmed_at && !app.reminder_sent_at && h > 0 && h <= window
        && await claim(db, app.id, "reminder_sent_at", now)) {
      // Q1: ask the customer to confirm they're still coming.
      await queueSms(db, app.id, "attendance_reminder", "customer", app.customer_phone,
        `Reminder — ${when(app)}${app.barber_name ? ` with ${app.barber_name}` : ""}. Please confirm you're still coming: ${await confirmHint(db, app)}`);
      result.reminded++;
    }
  }
  return result;
}

// ---------------------------------------------------------------- auth

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  return `${salt}:${crypto.scryptSync(password, salt, 32).toString("hex")}`;
}

function checkPassword(password: string, stored: string | null): boolean {
  if (!stored) return false;
  const [salt, hash] = stored.split(":");
  const candidate = crypto.scryptSync(password, salt, 32);
  return crypto.timingSafeEqual(candidate, Buffer.from(hash, "hex"));
}

function sameText(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// A short fingerprint of the current password, put in session tokens so that
// changing a password signs out sessions made with the old one.
const passwordVersion = (stored: string | null | undefined) => (stored ? stored.slice(0, 12) : "default");

async function sign(db: Db, payload: string): Promise<string> {
  return crypto.createHmac("sha256", await setting(db, "session_secret")).update(payload).digest("base64url");
}

async function isAdminPassword(db: Db, password: string): Promise<boolean> {
  const stored = await setting(db, "admin_password_hash");
  return stored ? checkPassword(password, stored) : sameText(password, ADMIN_PASSWORD);
}

// The signed-in admin changes the admin password (Settings). Every other admin
// session is signed out; this one gets a new token so it stays signed in.
export async function changeAdminPassword(db: Db, user: SessionUser | null, body: any, now = Date.now()) {
  requireAdmin(user);
  const current = typeof body?.current_password === "string" ? body.current_password : "";
  if (!(await isAdminPassword(db, current))) throw new HttpError(400, "The current password isn't right");
  const password = cleanNewPassword(body?.new_password);
  if (password === current) throw new HttpError(400, "Choose a password different from the current one");
  await saveSetting(db, "admin_password_hash", hashPassword(password));
  return login(db, { role: "admin", password }, now);
}

export async function login(db: Db, body: any, now = Date.now()): Promise<{ token: string; user: SessionUser }> {
  const password = typeof body?.password === "string" ? body.password : "";
  let user: SessionUser;
  let pwv: string;
  if (body?.role === "admin") {
    if (!(await isAdminPassword(db, password))) throw new HttpError(401, "Incorrect password");
    user = { role: "admin", barber_id: null, name: "Admin" };
    pwv = passwordVersion(await setting(db, "admin_password_hash"));
  } else if (body?.role === "barber") {
    const barber = await barberOf(db, Number(body.barber_id));
    if (!barber || !checkPassword(password, barber.password_hash)) {
      throw new HttpError(401, "Incorrect barber or password");
    }
    user = { role: "barber", barber_id: barber.id, name: barber.name };
    pwv = passwordVersion(barber.password_hash);
  } else {
    throw new HttpError(400, "Choose admin or a barber to sign in");
  }
  const payload = Buffer.from(JSON.stringify({ ...user, pwv, exp: now + SESSION_HOURS * HOUR })).toString("base64url");
  return { token: `${payload}.${await sign(db, payload)}`, user };
}

// Checks a session token's signature and expiry, and that it hasn't been signed out.
async function readToken(db: Db, header: string | undefined, now: number): Promise<{ token: string; data: any } | null> {
  const token = header?.startsWith("Bearer ") ? header.slice(7) : "";
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return null;
  const expected = await sign(db, payload);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  let data: any;
  try { data = JSON.parse(Buffer.from(payload, "base64url").toString()); } catch { return null; }
  if (!data || typeof data.exp !== "number" || data.exp < now) return null;
  if (await db.get("SELECT 1 AS x FROM signed_out_sessions WHERE token_hash = ?", tokenHash(token))) return null;
  return { token, data };
}

export async function verifyToken(db: Db, header: string | undefined, now = Date.now()): Promise<SessionUser | null> {
  const read = await readToken(db, header, now);
  if (!read) return null;
  const { data } = read;
  if (data.role === "barber") {
    // Barber removed, or password changed, since signing in: session no longer valid.
    const barber = await barberOf(db, Number(data.barber_id));
    if (!barber || data.pwv !== passwordVersion(barber.password_hash)) return null;
    return { role: "barber", barber_id: barber.id, name: barber.name };
  }
  if (data.role !== "admin" || data.pwv !== passwordVersion(await setting(db, "admin_password_hash"))) return null;
  return { role: "admin", barber_id: null, name: "Admin" };
}

// Sign out: this session's token stops working on the server straight away
// (other sessions, on other devices, stay signed in). Signing out twice, or
// with a token that has already ended, is fine.
export async function logout(db: Db, header: string | undefined, now = Date.now()) {
  const read = await readToken(db, header, now);
  if (read) {
    await db.run("INSERT INTO signed_out_sessions (token_hash, expires_at) VALUES (?, ?) ON CONFLICT (token_hash) DO NOTHING",
      tokenHash(read.token), nowIso(read.data.exp));
  }
  await db.run("DELETE FROM signed_out_sessions WHERE expires_at < ?", nowIso(now));
  return { success: true };
}

function requireStaff(user: SessionUser | null): SessionUser {
  if (!user) throw new HttpError(401, "Please sign in");
  return user;
}

function requireAdmin(user: SessionUser | null): SessionUser {
  if (requireStaff(user).role !== "admin") throw new HttpError(403, "Admin access required");
  return user!;
}

// ---------------------------------------------------------------- password reset by email

export type EmailSender = (to: string, subject: string, text: string) => Promise<void>;

const tokenHash = (token: string) => crypto.createHash("sha256").update(token).digest("hex");

// Step 1: someone on the sign-in screen enters their email. If it belongs to
// the admin or a barber, a one-time link (valid for an hour) is emailed to it.
// The answer is the same whether or not the email is known, so the form can't
// be used to find out who works at the shop.
export async function requestPasswordReset(db: Db, body: any, sendEmail: EmailSender | null, now = Date.now()) {
  // Until an email service is set up, there's no self-service reset: the admin
  // sets a barber's new password in Manage Barbers, and the admin password is
  // reset from Google Cloud (ADMIN_PASSWORD_HASH).
  if (!sendEmail) throw new HttpError(400, "Password reset by email isn't set up yet. Please ask the shop admin to reset your password.");
  const email = cleanOptionalEmail(body?.email);
  if (!email) throw new HttpError(400, "Enter your email address");

  const targets: { role: Role; barber_id: number | null; name: string }[] = [];
  const adminEmail = await setting(db, "admin_email");
  if (adminEmail && adminEmail.toLowerCase() === email) targets.push({ role: "admin", barber_id: null, name: "Admin" });
  for (const b of await db.all("SELECT id, name FROM barbers WHERE LOWER(email) = ?", email)) {
    targets.push({ role: "barber", barber_id: b.id, name: b.name });
  }

  for (const t of targets) {
    const recent = await db.get(
      "SELECT COUNT(*) AS n FROM password_resets WHERE role = ? AND COALESCE(barber_id, 0) = ? AND created_at > ?",
      t.role, t.barber_id ?? 0, nowIso(now - HOUR));
    if (Number(recent.n) >= RESETS_PER_HOUR) continue; // limit how many links one account gets

    const token = crypto.randomBytes(32).toString("base64url");
    await db.run(
      "INSERT INTO password_resets (role, barber_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
      t.role, t.barber_id, tokenHash(token), nowIso(now + RESET_LINK_MINUTES * 60_000), nowIso(now));

    if (!publicUrl()) {
      console.error("Password reset: PUBLIC_URL is not set, so no reset link can be emailed.");
      continue;
    }
    const link = `${publicUrl()}/staff?reset=${token}`;
    const who = t.role === "admin" ? "the admin account" : `${t.name}'s barber account`;
    const shop = await shopName(db);
    const subject = `${shop}: reset your password`;
    const text = `Someone asked to reset the password for ${who} at ${shop}.\n\n` +
      `Open this link within ${RESET_LINK_MINUTES} minutes to choose a new password:\n${link}\n\n` +
      `If you didn't ask for this, you can ignore this email. Your password stays the same.`;
    try {
      await sendEmail(email, subject, text);
    } catch (err) {
      console.error("Password reset email failed", err);
    }
  }
  return { success: true, message: "If that email belongs to a staff account here, a reset link is on its way." };
}

// Step 2: the person opens the link and chooses a new password.
export async function resetPassword(db: Db, body: any, now = Date.now()) {
  const token = typeof body?.token === "string" ? body.token.trim() : "";
  const password = cleanNewPassword(body?.password);
  const expired = () => new HttpError(400, "This reset link has expired or was already used. Please ask for a new one.");
  const row = token ? await db.get("SELECT * FROM password_resets WHERE token_hash = ?", tokenHash(token)) : undefined;
  if (!row || row.used_at || row.expires_at <= nowIso(now)) throw expired();
  // Use it once, even if two requests arrive together.
  const used = await db.run("UPDATE password_resets SET used_at = ? WHERE id = ? AND used_at IS NULL", nowIso(now), row.id);
  if (used.changes !== 1) throw expired();

  if (row.role === "admin") {
    await saveSetting(db, "admin_password_hash", hashPassword(password));
  } else {
    const barber = await barberOf(db, row.barber_id);
    if (!barber) throw new HttpError(400, "This account no longer exists");
    await db.run("UPDATE barbers SET password_hash = ? WHERE id = ?", hashPassword(password), barber.id);
  }
  // Any other links for the same account stop working.
  await db.run("UPDATE password_resets SET used_at = ? WHERE role = ? AND COALESCE(barber_id, 0) = ? AND used_at IS NULL",
    nowIso(now), row.role, row.barber_id ?? 0);
  return { success: true, role: row.role as Role, barber_id: row.barber_id as number | null };
}

// ---------------------------------------------------------------- validation

function cleanText(value: unknown, field: string, max = 100): string {
  if (typeof value !== "string" || !value.trim()) throw new HttpError(400, `${field} is required`);
  if (value.trim().length > max) throw new HttpError(400, `${field} is too long`);
  return value.trim();
}

function cleanPhone(value: unknown): string {
  const phone = cleanText(value, "Phone number", 30);
  const n = digits(phone).length;
  if (n < 7 || n > 15) throw new HttpError(400, "Please enter a valid phone number");
  return phone;
}

function cleanOptionalPhone(value: unknown): string | null {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) return null;
  return cleanPhone(value);
}

// Lower-cased email, or null when empty.
function cleanOptionalEmail(value: unknown): string | null {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) return null;
  if (typeof value !== "string") throw new HttpError(400, "Please enter a valid email address");
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, "Please enter a valid email address");
  return email;
}

function cleanDateTime(date: unknown, time: unknown) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date))) {
    throw new HttpError(400, "Please choose a valid date");
  }
  if (typeof time !== "string" || !TIME_SLOTS.includes(time)) throw new HttpError(400, "Please choose a valid time");
  return { date, time };
}

// Q3: every booking must have a barber.
async function requireBarberId(db: Db, value: unknown, message = "Please choose a barber"): Promise<number> {
  if (value === null || value === undefined || value === "") throw new HttpError(400, message);
  const id = Number(value);
  if (!Number.isInteger(id) || !(await barberOf(db, id))) throw new HttpError(400, "That barber doesn't exist");
  return id;
}

// ---------------------------------------------------------------- availability

const weekday = (date: string) => {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
};
const addDays = (date: string, n: number) => {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};
// Today's date in the shop's time zone.
const shopTodayIn = (tz: string, now: number) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(now));

function scheduleOf(barber: any): WeeklySchedule {
  if (!barber?.schedule) return DEFAULT_SCHEDULE;
  try { return { ...DEFAULT_SCHEDULE, ...JSON.parse(barber.schedule) }; } catch { return DEFAULT_SCHEDULE; }
}
const maxDaysOf = (barber: any) => barber?.max_days_ahead ?? DEFAULT_MAX_DAYS_AHEAD;
// TT-047: which days off a barber opens for premium requests (weekday numbers,
// 0 = Sunday). NULL keeps the earlier rule (TT-037): Sundays only.
function premiumDaysOf(barber: any): number[] {
  if (!barber?.premium_days) return [SUNDAY];
  try {
    const days = JSON.parse(barber.premium_days);
    return Array.isArray(days) ? days.filter((d: unknown) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6) : [SUNDAY];
  } catch { return [SUNDAY]; }
}

// Everything needed to work out one barber's open times over a date range,
// read in a few queries so the calendar doesn't need one query per slot.
interface SlotContext {
  barber: any;
  tz: string;
  premiumStart: string;
  premiumEnd: string;
  lead: number;
  timeOff: any[];
  taken: Set<string>; // "date time"
}

async function slotContext(db: Db, barber: any, from: string, to: string, exceptId: number | null = null): Promise<SlotContext> {
  const timeOff = await db.all("SELECT * FROM time_off WHERE barber_id = ? AND end_date >= ? AND start_date <= ?", barber.id, from, to);
  const booked = await db.all(
    "SELECT date, time FROM appointments WHERE barber_id = ? AND status <> 'cancelled' AND date >= ? AND date <= ? AND id <> ?",
    barber.id, from, to, exceptId ?? -1);
  return {
    barber,
    tz: await setting(db, "timezone"),
    premiumStart: await setting(db, "premium_start"),
    premiumEnd: await setting(db, "premium_end"),
    lead: await num(db, "min_lead_hours"),
    timeOff,
    taken: new Set(booked.map((r: any) => `${r.date} ${r.time}`)),
  };
}

// What kind of slot this is for the barber: 'normal' (within weekly hours),
// 'premium' (outside them, inside the premium window, barber opted in), or
// null with a reason. TT-037/TT-047: barbers who accept premium requests can also
// be requested on the days off they choose for it (Sundays unless they changed
// it); the whole premium window (7 AM to 9 PM) is premium then. Other days off
// stay closed.
function slotKind(ctx: SlotContext, date: string, time: string): { kind: "normal" | "premium" | null; reason?: string } {
  const { barber } = ctx;
  if (ctx.timeOff.some(t => t.start_date <= date && t.end_date >= date)) return { kind: null, reason: `${barber.name} is off that day` };
  const day = weekday(date);
  const hours = scheduleOf(barber)[String(day)];
  const inPremiumWindow = !!barber.accepts_premium && time >= ctx.premiumStart && time < ctx.premiumEnd;
  if (!hours) {
    if (inPremiumWindow && premiumDaysOf(barber).includes(day)) return { kind: "premium" };
    return { kind: null, reason: `${barber.name} doesn't work that day` };
  }
  if (time >= hours.start && time < hours.end) return { kind: "normal" };
  if (inPremiumWindow) return { kind: "premium" };
  return { kind: null, reason: `${barber.name} isn't available at that time` };
}

// Open slots on one date, or why there are none.
function openSlots(ctx: SlotContext, date: string, now: number) {
  const slots: { time: string; kind: "normal" | "premium" }[] = [];
  let reason = "";
  let anyWorking = false;
  for (const time of TIME_SLOTS) {
    const k = slotKind(ctx, date, time);
    if (!k.kind) { reason ||= k.reason ?? ""; continue; }
    anyWorking = true;
    if (hoursIn(ctx.tz, { date, time }, now) < ctx.lead || ctx.taken.has(`${date} ${time}`)) continue;
    slots.push({ time, kind: k.kind });
  }
  return { slots, message: slots.length ? undefined : anyWorking ? "No times left on this day" : reason };
}

// Customer-facing slots for one barber on one date.
export async function getAvailability(db: Db, barberId: unknown, date: unknown, now = Date.now()) {
  const barber = await barberOf(db, Number(barberId));
  if (!barber) throw new HttpError(404, "Barber not found");
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, "Please choose a valid date");
  const tz = await setting(db, "timezone");
  const today = shopTodayIn(tz, now);
  const maxDate = addDays(today, maxDaysOf(barber));
  const base: { date: string; max_date: string; premium_fee: string; slots: { time: string; kind: string }[]; message?: string } =
    { date, max_date: maxDate, premium_fee: await setting(db, "premium_fee"), slots: [] };
  if (date < today) return { ...base, message: "That date has passed" };
  if (date > maxDate) return { ...base, message: `${barber.name} takes bookings up to ${maxDaysOf(barber)} days ahead` };
  const { slots, message } = openSlots(await slotContext(db, barber, date, date), date, now);
  return slots.length ? { ...base, slots } : { ...base, message };
}

// TT-036/TT-038: which days a customer can pick for one barber, from today to
// the end of the barber's booking window, for the booking calendar. Days with
// no open time (day off, time off, fully booked) are left out.
export async function getAvailableDays(db: Db, barberId: unknown, now = Date.now()) {
  const barber = await barberOf(db, Number(barberId));
  if (!barber) throw new HttpError(404, "Barber not found");
  const tz = await setting(db, "timezone");
  const today = shopTodayIn(tz, now);
  const maxDate = addDays(today, maxDaysOf(barber));
  const ctx = await slotContext(db, barber, today, maxDate);
  const open: string[] = [];
  const premiumOnly: string[] = [];
  for (let d = today; d <= maxDate; d = addDays(d, 1)) {
    const { slots } = openSlots(ctx, d, now);
    if (!slots.length) continue;
    open.push(d);
    // TT-047: days with only premium times (e.g. a Sunday off) are marked on the calendar.
    if (slots.every(s => s.kind === "premium")) premiumOnly.push(d);
  }
  return {
    barber_id: barber.id, today, max_date: maxDate, max_days_ahead: maxDaysOf(barber), open_dates: open,
    premium_dates: premiumOnly,
    schedule: scheduleOf(barber), // the barber's own weekly hours, shown under the calendar
  };
}

// Weekly hours, booking horizon and premium opt-in. Barbers edit their own; admin edits anyone's.
function requireOwnOrAdmin(user: SessionUser | null, barberId: number) {
  const u = requireStaff(user);
  if (u.role !== "admin" && u.barber_id !== barberId) throw new HttpError(403, "You can only change your own availability");
  return u;
}

export async function getBarberAvailability(db: Db, user: SessionUser | null, barberId: number) {
  requireOwnOrAdmin(user, barberId);
  const barber = await barberOf(db, barberId);
  if (!barber) throw new HttpError(404, "Barber not found");
  return {
    barber_id: barber.id,
    schedule: scheduleOf(barber),
    max_days_ahead: maxDaysOf(barber),
    accepts_premium: !!barber.accepts_premium,
    premium_days: premiumDaysOf(barber),
    time_off: await db.all("SELECT * FROM time_off WHERE barber_id = ? ORDER BY start_date", barberId),
  };
}

export async function updateBarberAvailability(db: Db, user: SessionUser | null, barberId: number, body: any) {
  requireOwnOrAdmin(user, barberId);
  const barber = await barberOf(db, barberId);
  if (!barber) throw new HttpError(404, "Barber not found");
  let schedule = scheduleOf(barber);
  if (body?.schedule !== undefined) {
    const next: WeeklySchedule = {};
    for (let d = 0; d < 7; d++) {
      const h = body.schedule?.[String(d)];
      if (h === null || h === undefined) { next[String(d)] = null; continue; }
      if (!TIME_SLOTS.includes(h.start) || !(TIME_SLOTS.includes(h.end) || h.end === "21:00") || h.start >= h.end) {
        throw new HttpError(400, "Working hours must start before they end, between 7 AM and 9 PM");
      }
      next[String(d)] = { start: h.start, end: h.end };
    }
    schedule = next;
  }
  let maxDays = maxDaysOf(barber);
  if (body?.max_days_ahead !== undefined) {
    maxDays = Number(body.max_days_ahead);
    if (!Number.isInteger(maxDays) || maxDays < 1 || maxDays > 365) throw new HttpError(400, "Booking window must be 1–365 days");
  }
  const premium = body?.accepts_premium !== undefined ? (body.accepts_premium ? 1 : 0) : (barber.accepts_premium ? 1 : 0);
  let premiumDays = premiumDaysOf(barber);
  if (body?.premium_days !== undefined) {
    if (!Array.isArray(body.premium_days) || !body.premium_days.every((d: unknown) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6)) {
      throw new HttpError(400, "Premium days must be days of the week");
    }
    premiumDays = [...new Set<number>(body.premium_days)].sort();
  }
  await db.run("UPDATE barbers SET schedule = ?, max_days_ahead = ?, accepts_premium = ?, premium_days = ? WHERE id = ?",
    JSON.stringify(schedule), maxDays, premium, JSON.stringify(premiumDays), barberId);
  return getBarberAvailability(db, user, barberId);
}

const validDate = (d: unknown): d is string => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d);

export async function addTimeOff(db: Db, user: SessionUser | null, barberId: number, body: any) {
  requireOwnOrAdmin(user, barberId);
  if (!(await barberOf(db, barberId))) throw new HttpError(404, "Barber not found");
  const start = body?.start_date, end = body?.end_date || body?.start_date;
  if (!validDate(start) || !validDate(end) || end < start) throw new HttpError(400, "Choose a valid start and end date");
  const note = typeof body?.note === "string" ? body.note.trim().slice(0, 100) : null;
  await db.run("INSERT INTO time_off (barber_id, start_date, end_date, note) VALUES (?, ?, ?, ?)", barberId, start, end, note);
  // Existing bookings aren't cancelled automatically; tell staff how many clash.
  const clashes = await db.get(
    "SELECT COUNT(*) AS n FROM appointments WHERE barber_id = ? AND status <> 'cancelled' AND date >= ? AND date <= ?",
    barberId, start, end);
  return { ...(await getBarberAvailability(db, user, barberId)), clashing_bookings: Number(clashes.n) };
}

export async function removeTimeOff(db: Db, user: SessionUser | null, barberId: number, timeOffId: number) {
  requireOwnOrAdmin(user, barberId);
  await db.run("DELETE FROM time_off WHERE id = ? AND barber_id = ?", timeOffId, barberId);
  return getBarberAvailability(db, user, barberId);
}

// ---------------------------------------------------------------- appointments

const SELECT_APPOINTMENTS = `
  SELECT a.*, b.name AS barber_name
  FROM appointments a LEFT JOIN barbers b ON a.barber_id = b.id
`;

// What a customer sees about their own booking.
async function publicView(db: Db, app: any, now: number) {
  const h = await hoursUntil(db, app, now);
  const window = await num(db, "attendance_window_hours");
  const cutoff = await num(db, "cancel_cutoff_hours");
  return {
    ref: app.ref,
    customer_name: app.customer_name,
    date: app.date,
    time: app.time,
    status: app.status,
    barber_name: app.barber_name ?? null,
    can_cancel: app.status !== "cancelled" && h >= cutoff,
    cancel_cutoff_hours: cutoff,
    premium: !!app.premium,
    premium_fee: app.premium_fee ?? null,
    sms_consent: !!Number(app.sms_consent),
    barber_phone: (await barberOf(db, app.barber_id))?.phone ?? null,
    customer_confirmed: !!app.customer_confirmed_at,
    can_confirm_attendance: app.status !== "cancelled" && !app.customer_confirmed_at && h > 0 && h <= window,
    attendance_window_hours: window,
  };
}

const getApp = (db: Db, id: number) => db.get(`${SELECT_APPOINTMENTS} WHERE a.id = ?`, id);

const slotTaken = (name = "That barber") => new HttpError(409, `${name} already has a booking at that time`);

export async function createAppointment(db: Db, body: any, now = Date.now()) {
  const customer_name = cleanText(body?.customer_name, "Name");
  const customer_phone = cleanPhone(body?.customer_phone);
  const { date, time } = cleanDateTime(body?.date, body?.time);
  const barber_id = await requireBarberId(db, body?.barber_id);
  const barber = await barberOf(db, barber_id);

  const lead = await num(db, "min_lead_hours");
  if (await hoursUntil(db, { date, time }, now) < lead) {
    throw new HttpError(400, `Bookings must be made at least ${lead} hour${lead === 1 ? "" : "s"} in advance`);
  }
  if (date > addDays(shopTodayIn(await setting(db, "timezone"), now), maxDaysOf(barber))) {
    throw new HttpError(400, `${barber.name} takes bookings up to ${maxDaysOf(barber)} days ahead`);
  }
  const ctx = await slotContext(db, barber, date, date);
  const { kind, reason } = slotKind(ctx, date, time);
  if (!kind) throw new HttpError(400, reason!);
  const takenMessage = "That time was just taken. Please pick another.";
  if (ctx.taken.has(`${date} ${time}`)) throw new HttpError(409, takenMessage);
  const premium = kind === "premium";
  const fee = await setting(db, "premium_fee");
  if (premium && body?.premium_ack !== true) {
    throw new HttpError(400, `This is a premium time (+$${fee}). Please confirm you accept the premium fee.`);
  }

  // Premium requests always need the barber's approval.
  const auto = (await setting(db, "approval_mode")) === "auto" && !premium;
  let inserted: any;
  try {
    inserted = await db.get(
      "INSERT INTO appointments (customer_name, customer_phone, date, time, barber_id, status, ref, approved_by, premium, premium_fee, sms_consent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
      customer_name, customer_phone, date, time, barber_id, auto ? "confirmed" : "pending", await newRef(db), auto ? "auto" : null,
      premium ? 1 : 0, premium ? fee : null, body?.sms_consent === true ? 1 : 0);
  } catch (err) {
    // Someone else booked the same slot a moment earlier.
    if (err instanceof UniqueViolation) throw new HttpError(409, takenMessage);
    throw err;
  }
  const app = await getApp(db, Number(inserted.id));

  const contact = await barberContact(db, barber_id);
  const premiumNote = premium ? ` Premium request: +$${fee}, paid at the shop.` : "";
  await queueSms(db, app.id, auto ? "confirmed" : "received", "customer", customer_phone, auto
    ? `You're booked ${when(app)} with ${app.barber_name}. Code ${app.ref}. Cancel online up to ${await num(db, "cancel_cutoff_hours")}h before.${contact} Reply STOP to opt out.`
    : `We got your ${premium ? "premium " : ""}request for ${when(app)} with ${app.barber_name}. We'll text you when it's confirmed. Code ${app.ref}.${premiumNote}${contact} Reply STOP to opt out.`);
  if (!auto) {
    await queueSms(db, app.id, "new_request", "barber", barber?.phone,
      `New ${premium ? `PREMIUM (+$${fee}) ` : ""}booking request from ${customer_name}, ${when(app)}. Please approve in the staff dashboard.`);
  }
  // A booking made inside the warning/deadline window is handled right away.
  await runDueJobs(db, now);
  return publicView(db, await getApp(db, app.id), now);
}

// With no phone, `ref` can be the code-and-signature from a booking link (see bookingLink).
async function findByRefAndPhone(db: Db, ref: unknown, phone: unknown) {
  if (phone === undefined || phone === null) return findByLink(db, ref);
  const app = typeof ref === "string"
    ? await db.get(`${SELECT_APPOINTMENTS} WHERE a.ref = ?`, ref.trim().toUpperCase())
    : undefined;
  // Same message whether the code or the phone is wrong, so codes can't be probed.
  if (!app || typeof phone !== "string" || digits(app.customer_phone) !== digits(phone)) {
    throw new HttpError(404, "No booking found for that code and phone number");
  }
  return app;
}

async function findByLink(db: Db, link: unknown) {
  // Split at the first dash only: codes have none, but the signature can.
  const text = typeof link === "string" ? link.trim() : "";
  const dash = text.indexOf("-");
  const ref = dash > 0 ? text.slice(0, dash) : "";
  const sig = dash > 0 ? text.slice(dash + 1) : "";
  const app = ref && sig ? await db.get(`${SELECT_APPOINTMENTS} WHERE a.ref = ?`, ref.toUpperCase()) : undefined;
  if (!app || !sameText(sig, await bookingLinkSig(db, app))) {
    throw new HttpError(404, "This booking link doesn't work. Enter your booking code and phone number instead.");
  }
  return app;
}

export async function lookupAppointment(db: Db, ref: unknown, phone: unknown, now = Date.now()) {
  return publicView(db, await findByRefAndPhone(db, ref, phone), now);
}

export async function cancelByCustomer(db: Db, ref: unknown, phone: unknown, now = Date.now()) {
  const app = await findByRefAndPhone(db, ref, phone);
  if (app.status === "cancelled") throw new HttpError(400, "This booking is already cancelled");
  const cutoff = await num(db, "cancel_cutoff_hours");
  if (await hoursUntil(db, app, now) < cutoff) {
    throw new HttpError(400, `Bookings can only be cancelled online up to ${cutoff} hours before. Please call the shop.`);
  }
  const done = await db.run("UPDATE appointments SET status = 'cancelled', cancelled_by = 'customer' WHERE id = ? AND status <> 'cancelled'", app.id);
  if (done.changes === 1) {
    await queueSms(db, app.id, "cancelled", "barber", (await barberOf(db, app.barber_id))?.phone,
      `${app.customer_name} cancelled ${when(app)}.`);
    // The customer's own record that it went through (opted-in numbers only, like every customer text).
    await queueSms(db, app.id, "cancelled", "customer", app.customer_phone,
      `Your appointment ${when(app)}${app.barber_name ? ` with ${app.barber_name}` : ""} is cancelled, as you asked. ${rebookHint()}`);
  }
  return lookupAppointment(db, ref, phone, now);
}

// Q1: customer confirms they're still coming (within the attendance window).
export async function confirmAttendance(db: Db, ref: unknown, phone: unknown, now = Date.now()) {
  const app = await findByRefAndPhone(db, ref, phone);
  const view = await publicView(db, app, now);
  if (!view.can_confirm_attendance) {
    if (app.status === "cancelled") throw new HttpError(400, "This booking is cancelled");
    if (app.customer_confirmed_at) throw new HttpError(400, "You've already confirmed — see you soon!");
    throw new HttpError(400, `You can confirm within ${view.attendance_window_hours} hours of your appointment`);
  }
  await db.run("UPDATE appointments SET customer_confirmed_at = ? WHERE id = ?", nowIso(now), app.id);
  return lookupAppointment(db, ref, phone, now);
}

// Staff list. Adds computed fields used by the dashboard.
export async function listAppointments(db: Db, user: SessionUser | null, now = Date.now()) {
  const u = requireStaff(user);
  await runDueJobs(db, now);
  const rows = u.role === "admin"
    ? await db.all(`${SELECT_APPOINTMENTS} ORDER BY a.date ASC, a.time ASC`)
    : await db.all(`${SELECT_APPOINTMENTS} WHERE a.barber_id = ? ORDER BY a.date ASC, a.time ASC`, u.barber_id);
  const tz = await setting(db, "timezone");
  const deadline = await num(db, "approval_deadline_hours");
  const warnAt = await num(db, "approval_warning_hours");
  return rows.map((a: any) => {
    const start = startIn(tz, a);
    const h = (start - now) / HOUR;
    return {
      ...a,
      start_at: new Date(start).toISOString(),
      auto_approve_at: new Date(start - deadline * HOUR).toISOString(),
      needs_approval_soon: a.status === "pending" && h <= warnAt,
      is_past: h <= 0,
    };
  });
}

async function getForStaff(db: Db, u: SessionUser, id: number) {
  const app = await getApp(db, id);
  // Barbers get "not found" for other barbers' bookings, same as a missing one.
  if (!app || (u.role === "barber" && app.barber_id !== u.barber_id)) throw new HttpError(404, "Appointment not found");
  return app;
}

// Barbers (own bookings): approve, cancel, reschedule, move to another barber.
// Admin: all of that for every booking, plus edit customer details.
// Moving a booking to another barber (Q5, refined by TT-039):
//  - already approved: it stays approved; the customer is texted that it moved
//    to the new barber, and the new barber is texted about the new customer;
//  - still awaiting approval: the new barber has to approve it (unless
//    auto-approve is on and it isn't a premium request).
export async function updateAppointment(db: Db, user: SessionUser | null, id: number, body: any, now = Date.now()) {
  const u = requireStaff(user);
  const app = await getForStaff(db, u, id);

  if ((body?.customer_name !== undefined || body?.customer_phone !== undefined) && u.role !== "admin") {
    throw new HttpError(403, "Only the admin can edit customer details");
  }

  let { customer_name, customer_phone, date, time, barber_id, status, cancelled_by, approved_by,
    customer_confirmed_at, reminder_sent_at, warning_sent_at, customer_nudged_at } = app;

  if (body?.customer_name !== undefined) customer_name = cleanText(body.customer_name, "Name");
  if (body?.customer_phone !== undefined) customer_phone = cleanPhone(body.customer_phone);

  const rescheduled = (body?.date !== undefined && body.date !== app.date) || (body?.time !== undefined && body.time !== app.time);
  if (rescheduled) {
    if (app.status === "cancelled") throw new HttpError(400, "Cancelled bookings can't be rescheduled");
    ({ date, time } = cleanDateTime(body.date ?? date, body.time ?? time));
    if (await hoursUntil(db, { date, time }, now) <= 0) throw new HttpError(400, "Choose a time in the future");
    customer_confirmed_at = null; reminder_sent_at = null; warning_sent_at = null;
  }

  const moved = body?.barber_id !== undefined && Number(body.barber_id) !== app.barber_id;
  if (moved) {
    if (app.status === "cancelled") throw new HttpError(400, "Cancelled bookings can't be moved");
    barber_id = await requireBarberId(db, body.barber_id, "Choose a barber to move this booking to");
    if (app.status === "confirmed") {
      // TT-039: an approved booking stays approved with the new barber.
    } else if ((await setting(db, "approval_mode")) === "auto" && !app.premium) {
      status = "confirmed"; approved_by = "auto";
    } else {
      status = "pending"; approved_by = null;
    }
    warning_sent_at = null;
  }
  if (moved || rescheduled) {
    customer_nudged_at = null;
    const target = await barberOf(db, barber_id);
    const ctx = await slotContext(db, target, date, date, id);
    if (ctx.taken.has(`${date} ${time}`)) throw slotTaken(target?.name);
  }

  if (body?.status !== undefined && body.status !== app.status) {
    if (!["pending", "confirmed", "cancelled"].includes(body.status)) throw new HttpError(400, "Invalid status");
    if (moved && body.status === "confirmed" && status !== "confirmed" && u.role !== "admin") {
      throw new HttpError(403, "The new barber has to confirm this booking");
    }
    status = body.status;
    cancelled_by = status === "cancelled" ? u.role : null;
    approved_by = status === "confirmed" ? u.role : approved_by;
  }

  try {
    await db.run(`
      UPDATE appointments
      SET customer_name = ?, customer_phone = ?, date = ?, time = ?, barber_id = ?, status = ?,
          cancelled_by = ?, approved_by = ?, customer_confirmed_at = ?, reminder_sent_at = ?, warning_sent_at = ?,
          customer_nudged_at = ?
      WHERE id = ?
    `, customer_name, customer_phone, date, time, barber_id, status, cancelled_by, approved_by,
      customer_confirmed_at, reminder_sent_at, warning_sent_at, customer_nudged_at, id);
  } catch (err) {
    if (err instanceof UniqueViolation) throw slotTaken((await barberOf(db, barber_id))?.name);
    throw err;
  }

  // Text the customer (and the receiving barber) about what changed.
  const updated = await getApp(db, id);
  const phone = updated.customer_phone;
  if (status === "cancelled" && app.status !== "cancelled") {
    // No text for a booking whose time has already come (staff tidying up a no-show).
    if (await hoursUntil(db, app, now) > 0) await queueSms(db, id, "cancelled", "customer", phone,
      `Sorry — your appointment ${when(app)} has been cancelled. Please book again or call the shop.`);
  } else if (moved || rescheduled) {
    const what = moved && rescheduled
      ? `has been moved to ${updated.barber_name}, ${when(updated)}`
      : moved ? `${when(updated)} has been moved to ${updated.barber_name}`
      : `has been moved to ${when(updated)}`;
    const tail = updated.status === "pending" ? " We'll text you once it's confirmed." : "";
    await queueSms(db, id, moved ? "reassigned" : "rescheduled", "customer", phone,
      `Your appointment ${what}.${tail} Code ${updated.ref}.${await barberContact(db, updated.barber_id)}`);
    if (moved) {
      const newBarberPhone = (await barberOf(db, barber_id))?.phone;
      if (updated.status === "pending") {
        await queueSms(db, id, "new_request", "barber", newBarberPhone,
          `${updated.customer_name}'s booking ${when(updated)} was moved to you. Please approve it.`);
      } else {
        await queueSms(db, id, "new_customer", "barber", newBarberPhone,
          `New customer on your schedule: ${updated.customer_name}, ${when(updated)} (moved to you, already confirmed).`);
      }
    }
  } else if (status === "confirmed" && app.status !== "confirmed") {
    await queueSms(db, id, "confirmed", "customer", phone,
      `Your appointment ${when(updated)} with ${updated.barber_name} is confirmed. See you soon!${await barberContact(db, updated.barber_id)}`);
  }
  await runDueJobs(db, now);
}

export async function deleteAppointment(db: Db, user: SessionUser | null, id: number) {
  requireAdmin(user);
  await db.run("DELETE FROM appointments WHERE id = ?", id);
}

// ---------------------------------------------------------------- barbers

// A barber's specialties are kept in the barbers.specialty column: one per
// line, or "*" for every service the shop offers (including ones added later).
// A single value from before barbers could have several is simply a list of
// one, so existing barbers need no change.
export const ALL_SERVICES = "*";
const MAX_SPECIALTIES = 20;

export function specialtiesOf(stored: string | null | undefined): { all_services: boolean; specialties: string[] } {
  const value = (stored ?? "").trim();
  if (value === ALL_SERVICES) return { all_services: true, specialties: [] };
  return { all_services: false, specialties: value.split("\n").map(x => x.trim()).filter(Boolean) };
}

// How the specialties read in lists: "All services" or "Men's Haircut, Beard Trim".
export function specialtyLabel(stored: string | null | undefined): string {
  const { all_services, specialties } = specialtiesOf(stored);
  return all_services ? "All services" : specialties.join(", ");
}

// Takes { all_services: true }, { specialties: [...] } or the older
// { specialty: "..." }, and gives the value to store, or undefined if the
// body names none of them.
function cleanSpecialties(body: any): string | undefined {
  if (body?.all_services === true) return ALL_SERVICES;
  let list: unknown[];
  if (Array.isArray(body?.specialties)) list = body.specialties;
  else if (body?.specialty !== undefined) list = [body.specialty];
  else if (body?.all_services === false) list = [];
  else return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") throw new HttpError(400, "Each specialty must be text");
    const one = item.replace(/\s+/g, " ").trim();
    if (!one) continue;
    if (one === ALL_SERVICES) return ALL_SERVICES;
    if (one.length > 100) throw new HttpError(400, "A specialty is too long");
    if (seen.has(one.toLowerCase())) continue;
    seen.add(one.toLowerCase());
    out.push(one);
  }
  if (!out.length) throw new HttpError(400, "Choose at least one specialty, or All services");
  if (out.length > MAX_SPECIALTIES) throw new HttpError(400, `Choose ${MAX_SPECIALTIES} specialties at most, or All services`);
  return out.join("\n");
}

export async function listBarbers(db: Db, user: SessionUser | null) {
  const rows = await db.all("SELECT * FROM barbers ORDER BY name ASC");
  return rows.map((b: any) => {
    const out: any = {
      id: b.id, name: b.name, specialty: specialtyLabel(b.specialty), ...specialtiesOf(b.specialty),
      max_days_ahead: maxDaysOf(b), accepts_premium: !!b.accepts_premium,
      schedule: scheduleOf(b), // TT-047: weekly hours, shown in Manage Barbers
      premium_days: premiumDaysOf(b),
    };
    if (user?.role === "admin") { out.has_login = !!b.password_hash; out.phone = b.phone ?? null; out.email = b.email ?? null; }
    return out;
  });
}

function cleanPassword(value: unknown): string {
  if (typeof value !== "string" || value.length < 4) throw new HttpError(400, "Password must be at least 4 characters");
  return value;
}

// Passwords chosen through a reset link.
function cleanNewPassword(value: unknown): string {
  if (typeof value !== "string" || value.length < 8) throw new HttpError(400, "Choose a password of at least 8 characters");
  if (value.length > 200) throw new HttpError(400, "That password is too long");
  return value;
}

export async function createBarber(db: Db, user: SessionUser | null, body: any) {
  requireAdmin(user);
  const name = cleanText(body?.name, "Name");
  const specialty = cleanSpecialties(body);
  if (specialty === undefined) throw new HttpError(400, "Choose at least one specialty, or All services");
  const phone = cleanOptionalPhone(body?.phone);
  const email = cleanOptionalEmail(body?.email);
  const hash = body?.password ? hashPassword(cleanPassword(body.password)) : null;
  const row = await db.get("INSERT INTO barbers (name, specialty, password_hash, phone, email) VALUES (?, ?, ?, ?, ?) RETURNING id",
    name, specialty, hash, phone, email);
  return { id: Number(row.id) };
}

export async function updateBarber(db: Db, user: SessionUser | null, id: number, body: any) {
  requireAdmin(user);
  const barber = await barberOf(db, id);
  if (!barber) throw new HttpError(404, "Barber not found");
  const name = body?.name !== undefined ? cleanText(body.name, "Name") : barber.name;
  const specialty = cleanSpecialties(body) ?? barber.specialty;
  const phone = body?.phone !== undefined ? cleanOptionalPhone(body.phone) : barber.phone;
  const email = body?.email !== undefined ? cleanOptionalEmail(body.email) : barber.email;
  const hash = body?.password ? hashPassword(cleanPassword(body.password)) : barber.password_hash;
  await db.run("UPDATE barbers SET name = ?, specialty = ?, password_hash = ?, phone = ?, email = ? WHERE id = ?",
    name, specialty, hash, phone, email, id);
}

// Removes a barber. Their upcoming active bookings are either moved to another
// barber ('reassign': follows the moving rules above, customer texted) or
// cancelled ('cancel': customer texted). Past/cancelled bookings are kept.
export async function deleteBarber(db: Db, user: SessionUser | null, id: number, body: any, now = Date.now()) {
  const admin = requireAdmin(user);
  if (!(await barberOf(db, id))) throw new HttpError(404, "Barber not found");
  const tz = await setting(db, "timezone");
  const upcoming = (await db.all("SELECT * FROM appointments WHERE barber_id = ? AND status <> 'cancelled'", id))
    .filter((a: any) => hoursIn(tz, a, now) > 0);

  const action = body?.action ?? (upcoming.length ? undefined : "cancel");
  if (!["reassign", "cancel"].includes(action)) throw new HttpError(400, "Choose whether to move or cancel their upcoming bookings");
  let target: number | null = null;
  if (action === "reassign") {
    target = await requireBarberId(db, body?.reassign_to, "Choose another barber to take over the bookings");
    if (target === id) throw new HttpError(400, "Choose another barber to take over the bookings");
  }

  for (const app of upcoming) {
    if (action === "reassign") await updateAppointment(db, admin, app.id, { barber_id: target }, now);
    else await updateAppointment(db, admin, app.id, { status: "cancelled" }, now);
  }
  await db.run("UPDATE appointments SET barber_id = NULL WHERE barber_id = ?", id);
  await db.run("DELETE FROM time_off WHERE barber_id = ?", id);
  await db.run("DELETE FROM password_resets WHERE role = 'barber' AND barber_id = ?", id);
  await db.run("DELETE FROM barbers WHERE id = ?", id);
  return { upcoming_affected: upcoming.length };
}

// ---------------------------------------------------------------- calendar link (TT-040)

// Each barber gets a private link to a calendar feed of their bookings, which
// Apple Calendar (or Google Calendar, Outlook) subscribes to. It only goes one
// way: the calendar app shows TrimTime's bookings and refreshes them on its
// own schedule, and nothing changed there comes back to TrimTime. The link is
// the only key, so it holds a long random secret; making a new one stops the
// old one working. The feed has the customer's first name and the booking's
// time, status and code: no phone number and no surname.

const CALENDAR_TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url
const CALENDAR_DAYS_BACK = 30;
const CALENDAR_DAYS_AHEAD = 366;
const SLOT_MINUTES = 60;

const newCalendarToken = () => crypto.randomBytes(32).toString("base64url");
const calendarPath = (token: string) => `/calendar/${token}.ics`;

function requireOwnCalendar(user: SessionUser | null, barberId: number) {
  const u = requireStaff(user);
  if (u.role !== "admin" && u.barber_id !== barberId) throw new HttpError(403, "You can only see your own calendar link");
  return u;
}

// The barber's calendar link (its path; the page adds the site's address).
// Made the first time it's asked for.
export async function getCalendarLink(db: Db, user: SessionUser | null, barberId: number) {
  requireOwnCalendar(user, barberId);
  let barber = await barberOf(db, barberId);
  if (!barber) throw new HttpError(404, "Barber not found");
  if (!barber.calendar_token) {
    // Two page loads at once both end up with the same link.
    await db.run("UPDATE barbers SET calendar_token = ? WHERE id = ? AND calendar_token IS NULL", newCalendarToken(), barberId);
    barber = await barberOf(db, barberId);
  }
  return { barber_id: barber.id, path: calendarPath(barber.calendar_token) };
}

// A new link, for when the old one got out. The old one stops working at once.
export async function resetCalendarLink(db: Db, user: SessionUser | null, barberId: number) {
  requireOwnCalendar(user, barberId);
  if (!(await barberOf(db, barberId))) throw new HttpError(404, "Barber not found");
  await db.run("UPDATE barbers SET calendar_token = ? WHERE id = ?", newCalendarToken(), barberId);
  return getCalendarLink(db, user, barberId);
}

// iCalendar text: escape \ ; , and line breaks (RFC 5545 3.3.11).
const icsText = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
// "20261110T160000Z"
const icsTime = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

// Lines longer than 75 bytes are folded onto continuation lines starting with a space.
function foldLine(line: string): string {
  const out: string[] = [];
  let current = "";
  let bytes = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (bytes + n > (out.length ? 74 : 75)) {
      out.push(current);
      current = "";
      bytes = 0;
    }
    current += ch;
    bytes += n;
  }
  out.push(current);
  return out.join("\r\n ");
}

const firstName = (name: string) => name.trim().split(/\s+/)[0].replace(/[,;.]+$/, "") || "Customer";

// The feed for the barber whose link this is. Cancelled bookings are left
// out, so a booking cancelled in TrimTime leaves the calendar at its next refresh.
export async function calendarFeed(db: Db, token: unknown, now = Date.now()): Promise<string> {
  const notFound = new HttpError(404, "This calendar link isn't valid any more. Ask for the new link on your TrimTime staff page.");
  if (typeof token !== "string" || !CALENDAR_TOKEN_FORMAT.test(token)) throw notFound;
  const barber = await db.get("SELECT * FROM barbers WHERE calendar_token = ?", token);
  if (!barber || barber.calendar_token !== token) throw notFound;

  const tz = await setting(db, "timezone");
  const today = shopTodayIn(tz, now);
  const rows = await db.all(
    `${SELECT_APPOINTMENTS} WHERE a.barber_id = ? AND a.status <> 'cancelled' AND a.date >= ? AND a.date <= ? ORDER BY a.date, a.time`,
    barber.id, addDays(today, -CALENDAR_DAYS_BACK), addDays(today, CALENDAR_DAYS_AHEAD));
  const shop = await shopName(db);
  const staffPage = publicUrl() ? `${publicUrl()}/staff` : "";

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//TrimTime//Barber bookings//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${icsText(`${shop}: ${barber.name}`)}`,
    `X-WR-CALDESC:${icsText(`${barber.name}'s bookings at ${shop}. Change or cancel bookings in TrimTime, not here.`)}`,
    // A hint only: each calendar app decides how often it checks.
    "REFRESH-INTERVAL;VALUE=DURATION:PT15M",
    "X-PUBLISHED-TTL:PT15M",
  ];
  for (const app of rows) {
    const start = startIn(tz, app);
    const pending = app.status === "pending";
    const title = `${firstName(app.customer_name)}${pending ? " (needs approval)" : ""}${app.premium ? " · premium" : ""}`;
    const about = [
      `Booking code ${app.ref}.`,
      pending ? "Waiting for your approval." : "Confirmed.",
      app.premium ? `Premium time: +$${app.premium_fee ?? await setting(db, "premium_fee")}, paid at the shop.` : "",
      `To change or cancel it, use the TrimTime staff page${staffPage ? `: ${staffPage}` : ""}.`,
    ].filter(Boolean).join(" ");
    lines.push(
      "BEGIN:VEVENT",
      `UID:booking-${app.ref}@trimtime`,
      `DTSTAMP:${icsTime(now)}`,
      `DTSTART:${icsTime(start)}`,
      `DTEND:${icsTime(start + SLOT_MINUTES * 60_000)}`,
      `SUMMARY:${icsText(title)}`,
      `DESCRIPTION:${icsText(about)}`,
      `STATUS:${pending ? "TENTATIVE" : "CONFIRMED"}`,
      "TRANSP:OPAQUE",
      ...(staffPage ? [`URL:${staffPage}`] : []),
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  return lines.map(foldLine).join("\r\n") + "\r\n";
}
