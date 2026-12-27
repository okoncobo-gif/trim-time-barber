// Run with: npm test   (Node 22+; uses Node's built-in SQLite, no setup needed)
//
// To run the same tests against PostgreSQL as well, point TEST_DATABASE_URL at
// an empty database you don't mind the tests writing to, e.g.
//   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/trimtime_test npm test
// Each test gets its own schema there, dropped at the end.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import pg from "pg";
import * as b from "../server/booking.ts";
import { openSqlite, openPostgres, type Db } from "../server/db.ts";

// The tests use three sample barbers (Marcus = 1, Devon = 2, Jay = 3).
process.env.SEED_SAMPLE_BARBERS = "1";

// Fixed "now": Tue 2026-11-10 10:00 in Chicago (UTC-6) = 16:00 UTC.
const NOW = Date.UTC(2026, 10, 10, 16, 0);
const H = 3_600_000;
const admin: b.SessionUser = { role: "admin", barber_id: null, name: "Admin" };
const marcus: b.SessionUser = { role: "barber", barber_id: 1, name: "Marcus" };
const devon: b.SessionUser = { role: "barber", barber_id: 2, name: "Devon" };

const PG_URL = process.env.TEST_DATABASE_URL;
const opened: Db[] = [];
const schemas: string[] = [];
let pgAdmin: pg.Pool | undefined;

// A fresh, empty database (SQLite in memory, or a new Postgres schema), without the app's tables.
async function emptyDb(): Promise<Db> {
  if (!PG_URL) {
    const db = openSqlite(":memory:");
    opened.push(db);
    return db;
  }
  pgAdmin ??= new pg.Pool({ connectionString: PG_URL, max: 1 });
  const schema = `t_${crypto.randomBytes(6).toString("hex")}`;
  await pgAdmin.query(`CREATE SCHEMA ${schema}`);
  schemas.push(schema);
  const url = new URL(PG_URL);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const db = openPostgres(url.toString());
  opened.push(db);
  return db;
}

after(async () => {
  for (const db of opened) await db.close();
  if (pgAdmin) {
    for (const s of schemas) await pgAdmin.query(`DROP SCHEMA ${s} CASCADE`);
    await pgAdmin.end();
  }
});

async function setup() {
  const db = await emptyDb();
  await b.initDb(db);
  return db;
}

function book(db: Db, over: any = {}, now = NOW) {
  return b.createAppointment(db, {
    customer_name: "Sam", customer_phone: "(555) 123-4567",
    date: "2026-11-11", time: "14:00", barber_id: 1, sms_consent: true, ...over,
  }, now);
}
const idOf = async (db: Db, ref: string) => (await b.listAppointments(db, admin, NOW)).find((a: any) => a.ref === ref).id;
const msgs = async (db: Db, kind?: string) => (await b.listMessages(db, admin)).filter((m: any) => !kind || m.kind === kind);

const expectHttp = (p: Promise<unknown>, status: number) =>
  assert.rejects(p, (e: any) => e instanceof b.HttpError && e.status === status);

test("shop time zone conversion, including DST", () => {
  assert.equal(b.appointmentStart("2026-11-10", "10:00", "America/Chicago"), NOW); // CST
  assert.equal(b.appointmentStart("2026-07-01", "10:00", "America/Chicago"), Date.UTC(2026, 6, 1, 15, 0)); // CDT
});

test("bookings: at least 1 hour ahead, barber required (Q3)", async () => {
  const db = await setup();
  await expectHttp(book(db, { date: "2026-11-10", time: "10:00" }), 400);
  await expectHttp(book(db, { date: "2026-11-09" }), 400);
  await expectHttp(book(db, { barber_id: null }), 400);
  await expectHttp(book(db, { barber_id: "" }), 400);
  assert.ok(await book(db, { date: "2026-11-10", time: "11:00" })); // exactly 1h ahead is allowed
});

test("manual approval leaves bookings pending; auto confirms them; SMS queued", async () => {
  const db = await setup();
  assert.equal((await book(db)).status, "pending");
  assert.equal((await msgs(db, "received")).length, 1);
  await b.updateSetting(db, admin, "approval_mode", "auto");
  assert.equal((await book(db, { time: "15:00" })).status, "confirmed");
  assert.equal((await msgs(db, "confirmed"))[0].to_phone, "+15551234567");
  await expectHttp(b.updateSetting(db, admin, "approval_mode", "sometimes"), 400);
});

test("customer can look up and cancel with code + phone, only 2h+ before", async () => {
  const db = await setup();
  const late = await book(db, { date: "2026-11-10", time: "11:00" });
  const early = await book(db, { date: "2026-11-10", time: "13:00" });
  assert.equal((await b.lookupAppointment(db, late.ref, "555-123-4567", NOW)).can_cancel, false);
  await expectHttp(b.lookupAppointment(db, late.ref, "555-000-0000", NOW), 404);
  await expectHttp(b.cancelByCustomer(db, late.ref, "5551234567", NOW), 400);
  assert.equal((await b.cancelByCustomer(db, early.ref.toLowerCase(), "5551234567", NOW)).status, "cancelled");
  await expectHttp(b.cancelByCustomer(db, early.ref, "5551234567", NOW), 400);
});

test("Q6: warning 3h before, auto-approved 1h before if nobody approved", async () => {
  const db = await setup();
  await b.updateBarber(db, admin, 1, { phone: "555-777-0001" });
  await b.updateSetting(db, admin, "admin_phone", "555-999-0000");
  const app = await book(db, { date: "2026-11-10", time: "18:00" }); // 8h away
  assert.equal((await b.runDueJobs(db, NOW)).warned, 0);

  const in2h59 = Date.UTC(2026, 10, 10, 21, 1); // 15:01 local, 2h59m before
  assert.equal((await b.runDueJobs(db, in2h59)).warned, 1);
  assert.equal((await b.runDueJobs(db, in2h59)).warned, 0); // only once
  const warnings = await msgs(db, "approval_warning");
  assert.deepEqual(warnings.map((m: any) => m.to_role).sort(), ["admin", "barber"]);

  const listed = (await b.listAppointments(db, marcus, in2h59))[0];
  assert.equal(listed.needs_approval_soon, true);

  const in59 = Date.UTC(2026, 10, 10, 23, 1); // 59 min before
  assert.equal((await b.runDueJobs(db, in59)).auto_approved, 1);
  const afterIt = await b.lookupAppointment(db, app.ref, "5551234567", in59);
  assert.equal(afterIt.status, "confirmed");
  assert.equal((await b.listAppointments(db, admin, in59))[0].approved_by, "deadline");
});

test("scheduled jobs act once even when two app instances run them together", async () => {
  const db = await setup();
  await b.updateBarber(db, admin, 1, { phone: "555-777-0001" });
  await book(db, { date: "2026-11-10", time: "18:00" });
  const in2h59 = Date.UTC(2026, 10, 10, 21, 1);
  const [r1, r2] = await Promise.all([b.runDueJobs(db, in2h59), b.runDueJobs(db, in2h59)]);
  assert.equal(r1.warned + r2.warned, 1);
  assert.equal((await msgs(db, "approval_warning")).length, 1);

  const sent: string[] = [];
  const sender = async (to: string) => { sent.push(to); };
  await Promise.all([b.deliverQueued(db, sender), b.deliverQueued(db, sender)]);
  assert.equal(sent.length, (await msgs(db)).length); // each text sent exactly once
});

test("Q1: customer confirms attendance within 24h; reminder SMS sent once", async () => {
  const db = await setup();
  const app = await book(db, { date: "2026-11-12", time: "10:00" }); // 48h away
  await b.updateAppointment(db, marcus, await idOf(db, app.ref), { status: "confirmed" }, NOW);
  await expectHttp(b.confirmAttendance(db, app.ref, "5551234567", NOW), 400); // too early
  assert.equal((await b.lookupAppointment(db, app.ref, "5551234567", NOW)).can_confirm_attendance, false);

  const dayBefore = NOW + 25 * H;
  assert.equal((await b.runDueJobs(db, dayBefore)).reminded, 1);
  assert.equal((await b.runDueJobs(db, dayBefore)).reminded, 0);
  assert.match((await msgs(db, "attendance_reminder"))[0].body, /confirm you're still coming/);
  const confirmed = await b.confirmAttendance(db, app.ref, "555 123 4567", dayBefore);
  assert.equal(confirmed.customer_confirmed, true);
  await expectHttp(b.confirmAttendance(db, app.ref, "5551234567", dayBefore), 400);
});

test("reminder text links to the booking; the link confirms without code or phone", async () => {
  const db = await setup();
  process.env.PUBLIC_URL = "https://book.example.com/";
  try {
    const app = await book(db, { date: "2026-11-12", time: "10:00" });
    await b.updateAppointment(db, marcus, await idOf(db, app.ref), { status: "confirmed" }, NOW);
    const dayBefore = NOW + 25 * H;
    await b.runDueJobs(db, dayBefore);
    const body = (await msgs(db, "attendance_reminder"))[0].body;
    const m = body.match(/https:\/\/book\.example\.com\/my-booking\?b=([A-Z0-9]+-[\w-]+)$/);
    assert.ok(m, body);
    const link = m[1];
    assert.equal(link.split("-")[0], app.ref);

    assert.equal((await b.lookupAppointment(db, link, undefined, dayBefore)).ref, app.ref);
    await expectHttp(b.lookupAppointment(db, `${app.ref}-wrongsignature0`, undefined, dayBefore), 404);
    await expectHttp(b.lookupAppointment(db, app.ref, undefined, dayBefore), 404); // code alone isn't enough
    await expectHttp(b.lookupAppointment(db, link, "", dayBefore), 404); // a link isn't a code
    assert.equal((await b.confirmAttendance(db, link, undefined, dayBefore)).customer_confirmed, true);

    // Signatures are base64url, so some contain "-": those links must work too.
    const id = await idOf(db, app.ref);
    let withDash = 0;
    for (let i = 0; i < 40; i++) {
      await db.run("UPDATE settings SET value = ? WHERE key = 'session_secret'", `test-secret-${i}`);
      (db as any).settingsCache = undefined;
      const l = (await b.bookingLink(db, { id, ref: app.ref })).split("?b=")[1];
      if (l.split("-").length > 2) withDash++;
      assert.equal((await b.lookupAppointment(db, l, undefined, dayBefore)).ref, app.ref);
    }
    assert.ok(withDash > 0, "no signature with a dash was tried");
  } finally {
    delete process.env.PUBLIC_URL;
  }
});

test("without PUBLIC_URL the reminder says where to confirm", async () => {
  const db = await setup();
  const app = await book(db, { date: "2026-11-12", time: "10:00" });
  await b.updateAppointment(db, marcus, await idOf(db, app.ref), { status: "confirmed" }, NOW);
  await b.runDueJobs(db, NOW + 25 * H);
  assert.match((await msgs(db, "attendance_reminder"))[0].body, new RegExp(`My Booking on our booking site and enter code ${app.ref}$`));
});

test("barber sees only own bookings, approves, reschedules; can't edit customer details", async () => {
  const db = await setup();
  await b.updateBarber(db, admin, 1, { password: "marcus1" });
  const { token } = await b.login(db, { role: "barber", barber_id: 1, password: "marcus1" }, NOW);
  assert.deepEqual(await b.verifyToken(db, `Bearer ${token}`, NOW), marcus);

  const mine = await book(db, { barber_id: 1 });
  const devons = await book(db, { barber_id: 2 });
  assert.equal((await b.listAppointments(db, marcus, NOW)).length, 1);
  assert.equal((await b.listAppointments(db, admin, NOW)).length, 2);

  const id = await idOf(db, mine.ref);
  await b.updateAppointment(db, marcus, id, { status: "confirmed" }, NOW);
  assert.equal((await msgs(db, "confirmed")).length, 1);
  await b.updateAppointment(db, marcus, id, { date: "2026-11-12", time: "09:00" }, NOW);
  const moved = await b.lookupAppointment(db, mine.ref, "5551234567", NOW);
  assert.equal(moved.date, "2026-11-12");
  assert.equal(moved.status, "confirmed");
  assert.match((await msgs(db, "rescheduled"))[0].body, /has been moved to Thu, Nov 12, 9:00 AM/);
  await expectHttp(b.updateAppointment(db, marcus, id, { date: "2026-11-01" }, NOW), 400); // past
  await expectHttp(b.updateAppointment(db, marcus, id, { customer_name: "X" }, NOW), 403);
  await expectHttp(b.updateAppointment(db, marcus, await idOf(db, devons.ref), { status: "cancelled" }, NOW), 404);
  await expectHttp(b.deleteAppointment(db, marcus, id), 403);
  await expectHttp(b.listAppointments(db, null, NOW), 401);
});

test("TT-039: a confirmed booking moved to another barber stays confirmed; both are texted", async () => {
  const db = await setup();
  await b.updateBarber(db, admin, 2, { phone: "555-777-0002" });
  const app = await book(db, { barber_id: 1 });
  const id = await idOf(db, app.ref);
  await b.updateAppointment(db, marcus, id, { status: "confirmed" }, NOW);

  await b.updateAppointment(db, marcus, id, { barber_id: 2 }, NOW);
  assert.equal((await b.listAppointments(db, marcus, NOW)).length, 0);
  const forDevon = (await b.listAppointments(db, devon, NOW))[0];
  assert.equal(forDevon.status, "confirmed");
  assert.match((await msgs(db, "reassigned"))[0].body, /Wed, Nov 11, 2:00 PM has been moved to Devon\./);
  assert.doesNotMatch((await msgs(db, "reassigned"))[0].body, /once it's confirmed/);
  const toDevon = (await msgs(db, "new_customer")).find((m: any) => m.to_phone === "+15557770002");
  assert.match(toDevon.body, /New customer on your schedule: Sam/);
  await expectHttp(b.updateAppointment(db, marcus, id, { status: "confirmed" }, NOW), 404); // not Marcus's anymore
  await expectHttp(b.updateAppointment(db, devon, id, { barber_id: null }, NOW), 400); // barber required
  assert.equal((await b.lookupAppointment(db, app.ref, "5551234567", NOW)).barber_name, "Devon");
});

test("Q5: a booking still awaiting approval needs the new barber's approval after a move", async () => {
  const db = await setup();
  await b.updateBarber(db, admin, 2, { phone: "555-777-0002" });
  const app = await book(db, { barber_id: 1 });
  const id = await idOf(db, app.ref);
  await b.updateAppointment(db, marcus, id, { barber_id: 2 }, NOW);
  assert.equal((await b.listAppointments(db, devon, NOW))[0].status, "pending");
  assert.match((await msgs(db, "reassigned"))[0].body, /moved to Devon\. We'll text you once it's confirmed\./);
  assert.ok((await msgs(db, "new_request")).some((m: any) => m.to_phone === "+15557770002"));
  await b.updateAppointment(db, devon, id, { status: "confirmed" }, NOW);
  assert.equal((await b.lookupAppointment(db, app.ref, "5551234567", NOW)).status, "confirmed");
});

test("removing a barber moves or cancels upcoming bookings", async () => {
  const db = await setup();
  const a1 = await book(db, { barber_id: 3, time: "14:00" });
  const a2 = await book(db, { barber_id: 1, time: "15:00" });
  await expectHttp(b.deleteBarber(db, admin, 3, {}, NOW), 400); // must choose
  await expectHttp(b.deleteBarber(db, admin, 3, { action: "unassign" }, NOW), 400);
  await expectHttp(b.deleteBarber(db, admin, 3, { action: "reassign", reassign_to: 3 }, NOW), 400);
  assert.deepEqual(await b.deleteBarber(db, admin, 3, { action: "reassign", reassign_to: 2 }, NOW), { upcoming_affected: 1 });
  assert.equal((await b.lookupAppointment(db, a1.ref, "5551234567", NOW)).barber_name, "Devon");

  await b.deleteBarber(db, admin, 1, { action: "cancel" }, NOW);
  assert.equal((await b.lookupAppointment(db, a2.ref, "5551234567", NOW)).status, "cancelled");
  assert.equal((await b.listBarbers(db, null)).length, 1);
  assert.equal((await b.deleteBarber(db, admin, 2, { action: "cancel" }, NOW)).upcoming_affected, 1);
});

test("SMS delivery: logged as not_sent without Twilio; sent/failed with a sender", async () => {
  const db = await setup();
  await book(db);
  await b.deliverQueued(db, null);
  assert.equal((await msgs(db))[0].status, "not_sent");
  await book(db, { time: "15:00" });
  const sent: string[] = [];
  await b.deliverQueued(db, async (to) => { sent.push(to); });
  assert.deepEqual(sent, ["+15551234567"]);
  await book(db, { time: "16:00" });
  await b.deliverQueued(db, async () => { throw new Error("boom"); });
  assert.equal((await msgs(db))[0].status, "failed");
  assert.equal(b.toE164("+44 20 7946 0958"), "+442079460958");
});

test("a send cut off midway is retried once after 10 minutes, then marked failed", async () => {
  const db = await setup();
  const sent: string[] = [];
  const sender = async (to: string) => { sent.push(to); };
  const status = async (id: number) => (await msgs(db)).find((m: any) => m.id === id).status;
  // A text whose send was cut off: left 'sending'.
  const stuckText = async (time: string, sendingAt: string | null, error: string | null) => {
    await book(db, { time });
    const id = (await msgs(db))[0].id;
    await db.run("UPDATE messages SET status = CASE WHEN id = ? THEN 'sending' ELSE 'not_sent' END, sending_at = ?, error = ? WHERE status = 'queued'",
      id, sendingAt, error);
    return id;
  };
  const at = new Date(NOW).toISOString();

  const first = await stuckText("14:00", at, null);
  await b.deliverQueued(db, sender, NOW + 5 * 60_000);
  assert.equal(sent.length, 0); // too soon: it may still be sending
  await b.deliverQueued(db, sender, NOW + 11 * 60_000);
  assert.equal(sent.length, 1);
  assert.equal(await status(first), "sent");

  const second = await stuckText("15:00", at, "Retried after an interrupted send");
  await b.deliverQueued(db, sender, NOW + 11 * 60_000);
  assert.equal(sent.length, 1); // cut off twice: not sent again
  assert.equal(await status(second), "failed");

  const old = await stuckText("16:00", null, null);
  await b.deliverQueued(db, sender, NOW);
  assert.equal(sent.length, 1); // from before send times were kept: not resent late
  assert.equal(await status(old), "failed");
});

test("SMS log is admin only", async () => {
  const db = await setup();
  await expectHttp(b.listMessages(db, marcus), 403);
});

test("sign out ends that session on the server; other sessions stay signed in", async () => {
  const db = await setup();
  const first = (await b.login(db, { role: "admin", password: "admin" }, NOW)).token;
  const other = (await b.login(db, { role: "admin", password: "admin" }, NOW + 1000)).token;
  await b.updateBarber(db, admin, 1, { password: "marcus1" });
  const barber = (await b.login(db, { role: "barber", barber_id: 1, password: "marcus1" }, NOW)).token;

  assert.deepEqual(await b.logout(db, `Bearer ${first}`, NOW), { success: true });
  assert.equal(await b.verifyToken(db, `Bearer ${first}`, NOW), null);
  assert.equal((await b.verifyToken(db, `Bearer ${other}`, NOW))?.role, "admin");
  await b.logout(db, `Bearer ${barber}`, NOW);
  assert.equal(await b.verifyToken(db, `Bearer ${barber}`, NOW), null);

  // Signing out again, with a broken token or none, is harmless.
  await b.logout(db, `Bearer ${first}`, NOW);
  await b.logout(db, "Bearer garbage.sig", NOW);
  await b.logout(db, undefined, NOW);
  // A new sign-in works as usual.
  const again = (await b.login(db, { role: "admin", password: "admin" }, NOW + 2000)).token;
  assert.equal((await b.verifyToken(db, `Bearer ${again}`, NOW))?.role, "admin");

  // Signed-out entries are cleared once those sessions would have expired anyway.
  await b.logout(db, `Bearer ${other}`, NOW + 13 * H);
  assert.equal(Number((await db.get("SELECT COUNT(*) AS n FROM signed_out_sessions")).n), 0);
});

test("tokens, sessions of removed barbers, private settings", async () => {
  const db = await setup();
  await expectHttp(b.login(db, { role: "admin", password: "wrong" }), 401);
  const { token } = await b.login(db, { role: "admin", password: "admin" }, NOW);
  assert.equal((await b.verifyToken(db, `Bearer ${token}`, NOW))?.role, "admin");
  assert.equal(await b.verifyToken(db, `Bearer ${token}x`, NOW), null);
  assert.equal(await b.verifyToken(db, `Bearer garbage.sig`, NOW), null);
  assert.equal(await b.verifyToken(db, `Bearer ${token}`, NOW + 13 * H), null);

  await b.updateBarber(db, admin, 2, { password: "devon" });
  const devonToken = (await b.login(db, { role: "barber", barber_id: 2, password: "devon" }, NOW)).token;
  await b.deleteBarber(db, admin, 2, {}, NOW);
  assert.equal(await b.verifyToken(db, `Bearer ${devonToken}`, NOW), null);

  await b.updateSetting(db, admin, "admin_phone", "555-999-0000");
  await b.updateSetting(db, admin, "admin_email", " Owner@Example.com ");
  const pub = await b.getPublicSettings(db);
  assert.equal("session_secret" in pub || "admin_phone" in pub || "admin_email" in pub, false);
  const priv = await b.getAdminSettings(db, admin);
  assert.equal(priv.admin_phone, "555-999-0000");
  assert.equal(priv.admin_email, "owner@example.com");
  await expectHttp(b.updateSetting(db, admin, "admin_email", "not-an-email"), 400);
  await expectHttp(b.updateSetting(db, admin, "session_secret", "x"), 400);
  await expectHttp(b.updateSetting(db, admin, "admin_password_hash", "x"), 400);
});

test("password reset by email: admin and barbers, one-time links, old sessions signed out", async () => {
  const db = await setup();
  process.env.PUBLIC_URL = "https://trimtime.example";
  const sent: { to: string; text: string }[] = [];
  const mailer = async (to: string, _subject: string, text: string) => { sent.push({ to, text }); };
  const linkToken = () => /\?reset=([\w-]+)/.exec(sent.at(-1)!.text)![1];

  await b.updateSetting(db, admin, "admin_email", "owner@example.com");
  await b.updateBarber(db, admin, 1, { email: "Marcus@Example.com", password: "marcus1" });
  assert.equal((await b.listBarbers(db, admin)).find((x: any) => x.id === 1).email, "marcus@example.com");
  assert.equal("email" in (await b.listBarbers(db, null))[0], false); // not public

  // Unknown email: same answer, nothing sent.
  const unknown = await b.requestPasswordReset(db, { email: "nobody@example.com" }, mailer, NOW);
  assert.equal(unknown.success, true);
  assert.equal(sent.length, 0);
  await expectHttp(b.requestPasswordReset(db, { email: "" }, mailer, NOW), 400);

  // Admin: sign in with the default password, reset it, old session stops working.
  const oldAdmin = (await b.login(db, { role: "admin", password: "admin" }, NOW)).token;
  await b.requestPasswordReset(db, { email: "OWNER@example.com" }, mailer, NOW);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "owner@example.com");
  assert.match(sent[0].text, /https:\/\/trimtime\.example\/staff\?reset=/);
  const adminToken = linkToken();
  await expectHttp(b.resetPassword(db, { token: adminToken, password: "short" }, NOW), 400);
  assert.deepEqual(await b.resetPassword(db, { token: adminToken, password: "new-admin-pass" }, NOW),
    { success: true, role: "admin", barber_id: null });
  await expectHttp(b.resetPassword(db, { token: adminToken, password: "another-pass" }, NOW), 400); // used once
  assert.equal(await b.verifyToken(db, `Bearer ${oldAdmin}`, NOW), null);
  await expectHttp(b.login(db, { role: "admin", password: "admin" }, NOW), 401);
  const newAdmin = (await b.login(db, { role: "admin", password: "new-admin-pass" }, NOW)).token;
  assert.equal((await b.verifyToken(db, `Bearer ${newAdmin}`, NOW))?.role, "admin");

  // Barber: link expires after an hour.
  await b.requestPasswordReset(db, { email: "marcus@example.com" }, mailer, NOW);
  assert.match(sent.at(-1)!.text, /Marcus's barber account/);
  await expectHttp(b.resetPassword(db, { token: linkToken(), password: "marcus-new-1" }, NOW + 61 * 60_000), 400);
  await b.requestPasswordReset(db, { email: "marcus@example.com" }, mailer, NOW);
  const t = linkToken();
  await b.resetPassword(db, { token: t, password: "marcus-new-1" }, NOW);
  await expectHttp(b.login(db, { role: "barber", barber_id: 1, password: "marcus1" }, NOW), 401);
  assert.ok(await b.login(db, { role: "barber", barber_id: 1, password: "marcus-new-1" }, NOW));
  await expectHttp(b.resetPassword(db, { token: "made-up", password: "whatever-123" }, NOW), 400);

  // At most 3 links per account per hour.
  const before = sent.length;
  for (let i = 0; i < 5; i++) await b.requestPasswordReset(db, { email: "marcus@example.com" }, mailer, NOW + 1000);
  assert.equal(sent.length - before, 1); // 2 already sent this hour
  await b.requestPasswordReset(db, { email: "marcus@example.com" }, mailer, NOW + 2 * H);
  assert.equal(sent.length - before, 2);

  // Without an email service there's no self-service reset: the answer says to ask the admin.
  const before2 = sent.length;
  await expectHttp(b.requestPasswordReset(db, { email: "owner@example.com" }, null, NOW + 3 * H), 400);
  assert.equal(sent.length, before2);
});

test("admin changes the admin password in Settings", async () => {
  const db = await setup();
  const first = await b.login(db, { role: "admin", password: "admin" }, NOW);
  const other = (await b.login(db, { role: "admin", password: "admin" }, NOW)).token;
  const me = await b.verifyToken(db, `Bearer ${first.token}`, NOW);

  await expectHttp(b.changeAdminPassword(db, null, { current_password: "admin", new_password: "long-new-pass" }, NOW), 401);
  await expectHttp(b.changeAdminPassword(db, marcus, { current_password: "admin", new_password: "long-new-pass" }, NOW), 403);
  await expectHttp(b.changeAdminPassword(db, me, { current_password: "wrong", new_password: "long-new-pass" }, NOW), 400);
  await expectHttp(b.changeAdminPassword(db, me, { current_password: "admin", new_password: "short" }, NOW), 400);

  const changed = await b.changeAdminPassword(db, me, { current_password: "admin", new_password: "long-new-pass" }, NOW);
  // This session gets a fresh token; every older admin session is signed out.
  assert.equal((await b.verifyToken(db, `Bearer ${changed.token}`, NOW))?.role, "admin");
  assert.equal(await b.verifyToken(db, `Bearer ${first.token}`, NOW), null);
  assert.equal(await b.verifyToken(db, `Bearer ${other}`, NOW), null);
  await expectHttp(b.login(db, { role: "admin", password: "admin" }, NOW), 401);
  assert.ok(await b.login(db, { role: "admin", password: "long-new-pass" }, NOW));
  // The stored value is a salted hash, not the password.
  const stored = (await db.get("SELECT value FROM settings WHERE key = 'admin_password_hash'")).value;
  assert.match(stored, /^[0-9a-f]{32}:[0-9a-f]{64}$/);
  assert.equal(stored.includes("long-new-pass"), false);
});

test("admin password set or reset from Google Cloud with ADMIN_PASSWORD_HASH", async () => {
  const db = await setup();
  // The same hash the Cloud Shell command in docs/LAUNCH-SETUP.md makes.
  const makeHash = (password: string) => {
    const salt = crypto.randomBytes(16).toString("hex");
    return `${salt}:${crypto.scryptSync(password, salt, 32).toString("hex")}`;
  };
  const oldSession = (await b.login(db, { role: "admin", password: "admin" }, NOW)).token;

  // A value that isn't a hash (e.g. the password pasted by mistake) is ignored.
  await b.applyAdminPasswordHash(db, "my-plain-password");
  assert.ok(await b.login(db, { role: "admin", password: "admin" }, NOW));

  await b.applyAdminPasswordHash(db, makeHash("from-cloud-shell-1"));
  await expectHttp(b.login(db, { role: "admin", password: "admin" }, NOW), 401);
  assert.equal(await b.verifyToken(db, `Bearer ${oldSession}`, NOW), null);
  const session = await b.login(db, { role: "admin", password: "from-cloud-shell-1" }, NOW);

  // A later change in Settings survives restarts with the same ADMIN_PASSWORD_HASH.
  const hash1 = makeHash("ignored");
  await b.applyAdminPasswordHash(db, hash1);
  const me = await b.verifyToken(db, `Bearer ${(await b.login(db, { role: "admin", password: "ignored" }, NOW)).token}`, NOW);
  await b.changeAdminPassword(db, me, { current_password: "ignored", new_password: "changed-in-app" }, NOW);
  await b.applyAdminPasswordHash(db, hash1); // restart: same value, not applied again
  await b.initDb(db);
  assert.ok(await b.login(db, { role: "admin", password: "changed-in-app" }, NOW));
  assert.equal(await b.verifyToken(db, `Bearer ${session.token}`, NOW), null);

  // Forgot it: a new hash resets it.
  await b.applyAdminPasswordHash(db, makeHash("reset-again-2"));
  await expectHttp(b.login(db, { role: "admin", password: "changed-in-app" }, NOW), 401);
  assert.ok(await b.login(db, { role: "admin", password: "reset-again-2" }, NOW));
  await b.applyAdminPasswordHash(db, undefined); // not set: nothing changes
  assert.ok(await b.login(db, { role: "admin", password: "reset-again-2" }, NOW));
});

test("admin resets a barber's password and the barber is signed out", async () => {
  const db = await setup();
  await b.updateBarber(db, admin, 1, { password: "marcus1" });
  const old = (await b.login(db, { role: "barber", barber_id: 1, password: "marcus1" }, NOW)).token;
  await expectHttp(b.updateBarber(db, marcus, 1, { password: "marcus2" }), 403); // barbers can't
  await b.updateBarber(db, admin, 1, { password: "temp-pass-9" });
  assert.equal(await b.verifyToken(db, `Bearer ${old}`, NOW), null);
  await expectHttp(b.login(db, { role: "barber", barber_id: 1, password: "marcus1" }, NOW), 401);
  assert.ok(await b.login(db, { role: "barber", barber_id: 1, password: "temp-pass-9" }, NOW));
  // Leaving the password blank keeps it.
  await b.updateBarber(db, admin, 1, { name: "Marcus" });
  assert.ok(await b.login(db, { role: "barber", barber_id: 1, password: "temp-pass-9" }, NOW));
});

test("input validation and existing databases get new columns", async () => {
  const db = await setup();
  await expectHttp(book(db, { customer_name: "  " }), 400);
  await expectHttp(book(db, { customer_phone: "12" }), 400);
  await expectHttp(book(db, { time: "14:30" }), 400);
  await expectHttp(book(db, { barber_id: 99 }), 400);
  await expectHttp(b.createBarber(db, admin, { name: "Kim", specialty: "Cuts", email: "nope" }), 400);

  const old = await emptyDb();
  const id = old.dialect === "postgres" ? "SERIAL PRIMARY KEY" : "INTEGER PRIMARY KEY AUTOINCREMENT";
  await old.exec(`CREATE TABLE appointments (id ${id}, customer_name TEXT NOT NULL,
    customer_phone TEXT NOT NULL, date TEXT NOT NULL, time TEXT NOT NULL, status TEXT DEFAULT 'pending',
    barber_id INTEGER, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`);
  await old.run("INSERT INTO appointments (customer_name, customer_phone, date, time) VALUES ('Old', '5551112222', '2026-12-01', '10:00')");
  await b.initDb(old);
  await b.initDb(old); // safe to run again on every start
  assert.match((await b.listAppointments(old, admin, NOW))[0].ref, /^[A-Z2-9]{6}$/);
  assert.equal((await b.listBarbers(old, null)).length, 3); // starter barbers added once
});

test("availability: weekly hours, days off, time off, booking horizon, no double-booking", async () => {
  const db = await setup();
  // Default: Tue–Sat 9–7. 2026-11-15 is a Sunday.
  const sun = await b.getAvailability(db, 1, "2026-11-15", NOW);
  assert.equal(sun.slots.length, 0);
  assert.match(sun.message!, /doesn't work that day/);
  await expectHttp(book(db, { date: "2026-11-15" }), 400);

  const wed = await b.getAvailability(db, 1, "2026-11-11", NOW);
  assert.deepEqual(wed.slots.map((x: any) => x.time), ["09:00","10:00","11:00","12:00","13:00","14:00","15:00","16:00","17:00","18:00"]);
  await book(db, { time: "14:00" });
  assert.equal((await b.getAvailability(db, 1, "2026-11-11", NOW)).slots.some((x: any) => x.time === "14:00"), false);
  await expectHttp(book(db, { time: "14:00", customer_phone: "5559998888" }), 409);
  assert.ok(await book(db, { time: "14:00", barber_id: 2 })); // other barber is free

  // Today: slots under 1h lead are hidden (now = 10:00).
  assert.equal((await b.getAvailability(db, 1, "2026-11-10", NOW)).slots[0].time, "11:00");

  // Barber changes own hours and horizon; can't change someone else's.
  await b.updateBarberAvailability(db, marcus, 1, { schedule: { ...b.DEFAULT_SCHEDULE, "0": { start: "10:00", end: "14:00" } }, max_days_ahead: 7 });
  assert.equal((await b.getAvailability(db, 1, "2026-11-15", NOW)).slots.length, 4);
  await expectHttp(b.updateBarberAvailability(db, marcus, 2, { max_days_ahead: 7 }), 403);
  await expectHttp(b.updateBarberAvailability(db, marcus, 1, { max_days_ahead: 0 }), 400);
  await expectHttp(b.updateBarberAvailability(db, marcus, 1, { schedule: { "2": { start: "15:00", end: "10:00" } } }), 400);
  assert.match((await b.getAvailability(db, 1, "2026-11-18", NOW)).message!, /up to 7 days ahead/);
  await expectHttp(book(db, { date: "2026-11-18" }), 400);

  // Time off blocks the day and reports clashing bookings.
  const r = await b.addTimeOff(db, marcus, 1, { start_date: "2026-11-11", end_date: "2026-11-12", note: "Vacation" });
  assert.equal(r.clashing_bookings, 1);
  assert.match((await b.getAvailability(db, 1, "2026-11-11", NOW)).message!, /off that day/);
  await b.removeTimeOff(db, admin, 1, r.time_off[0].id);
  assert.ok((await b.getAvailability(db, 1, "2026-11-11", NOW)).slots.length > 0);
  assert.equal((await b.listBarbers(db, null)).find((x: any) => x.id === 1).max_days_ahead, 7);
});

test("TT-004: two customers booking the same slot at the same moment — only one gets it", async () => {
  const db = await setup();
  const results = await Promise.allSettled([
    book(db, { customer_phone: "5550000001" }),
    book(db, { customer_phone: "5550000002" }),
    book(db, { customer_phone: "5550000003" }),
  ]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  for (const r of results) {
    if (r.status === "rejected") assert.equal((r.reason as b.HttpError).status, 409);
  }
  // A cancelled booking frees the slot again.
  const winner = (results.find(r => r.status === "fulfilled") as PromiseFulfilledResult<any>).value;
  await b.updateAppointment(db, admin, await idOf(db, winner.ref), { status: "cancelled" }, NOW);
  assert.ok(await book(db, { customer_phone: "5550000004" }));
});

test("TT-036/TT-038: booking calendar lists only days with open times, up to the booking window", async () => {
  const db = await setup();
  const days = await b.getAvailableDays(db, 1, NOW);
  assert.equal(days.today, "2026-11-10");
  assert.equal(days.max_date, "2026-12-10");
  assert.equal(days.open_dates[0], "2026-11-10");
  assert.equal(days.open_dates.includes("2026-11-15"), false); // Sunday off
  assert.equal(days.open_dates.includes("2026-11-16"), false); // Monday off
  assert.equal(days.open_dates.at(-1), "2026-12-10");

  await b.addTimeOff(db, admin, 1, { start_date: "2026-11-11", end_date: "2026-11-11" });
  await b.updateBarberAvailability(db, admin, 1, { max_days_ahead: 7 });
  // Fill Thursday completely.
  for (const time of ["09:00","10:00","11:00","12:00","13:00","14:00","15:00","16:00","17:00","18:00"]) {
    await book(db, { date: "2026-11-12", time, customer_phone: `555000${time.slice(0, 2)}00` });
  }
  const after7 = await b.getAvailableDays(db, 1, NOW);
  assert.equal(after7.max_date, "2026-11-17");
  assert.deepEqual(after7.open_dates, ["2026-11-10", "2026-11-13", "2026-11-14", "2026-11-17"]);
  await expectHttp(b.getAvailableDays(db, 99, NOW), 404);
});

test("premium requests: opt-in, outside hours, fee acknowledged, never auto-approved", async () => {
  const db = await setup();
  assert.equal((await b.getAvailability(db, 1, "2026-11-11", NOW)).slots.some((x: any) => x.kind === "premium"), false);
  await expectHttp(book(db, { time: "19:00" }), 400); // not opted in

  await b.updateBarberAvailability(db, marcus, 1, { accepts_premium: true });
  await b.updateSetting(db, admin, "premium_fee", "30");
  await expectHttp(b.updateSetting(db, admin, "premium_fee", "lots"), 400);
  const slots = (await b.getAvailability(db, 1, "2026-11-11", NOW)).slots;
  assert.deepEqual(slots.filter((x: any) => x.kind === "premium").map((x: any) => x.time), ["07:00", "08:00", "19:00", "20:00"]);
  assert.equal((await b.getAvailability(db, 1, "2026-11-16", NOW)).slots.length, 0); // Mondays stay closed

  await expectHttp(book(db, { time: "19:00" }), 400); // fee not acknowledged
  await b.updateSetting(db, admin, "approval_mode", "auto");
  const p = await book(db, { time: "19:00", premium_ack: true });
  assert.equal(p.status, "pending"); // even in auto mode
  assert.equal(p.premium, true);
  assert.equal(p.premium_fee, "30");
  assert.match((await msgs(db, "received"))[0].body, /premium request.*\+\$30/i);

  // At the deadline a premium request stays pending and the customer is nudged once.
  await b.updateBarber(db, admin, 1, { phone: "555-777-0001" });
  const in59 = Date.UTC(2026, 10, 12, 0, 1); // Wed 18:01 local, 59 min before 19:00
  const r = await b.runDueJobs(db, in59);
  assert.equal(r.auto_approved, 0);
  assert.equal(r.nudged, 1);
  assert.equal((await b.runDueJobs(db, in59)).nudged, 0);
  assert.equal((await b.lookupAppointment(db, p.ref, "5551234567", in59)).status, "pending");
  assert.match((await msgs(db, "text_your_barber"))[0].body, /text Marcus directly at 555-777-0001/);
});

test("TT-037: barbers who accept premium can be requested on Sundays, all day as premium", async () => {
  const db = await setup();
  assert.equal((await b.getAvailability(db, 1, "2026-11-15", NOW)).slots.length, 0);
  await b.updateBarberAvailability(db, admin, 1, { accepts_premium: true });
  const sun = (await b.getAvailability(db, 1, "2026-11-15", NOW)).slots;
  assert.equal(sun.length, 14); // 7 AM to 8 PM starts
  assert.ok(sun.every((x: any) => x.kind === "premium"));
  await expectHttp(book(db, { date: "2026-11-15", time: "10:00" }), 400); // fee must be accepted
  const p = await book(db, { date: "2026-11-15", time: "10:00", premium_ack: true });
  assert.equal(p.premium, true);
  assert.ok((await b.getAvailableDays(db, 1, NOW)).open_dates.includes("2026-11-15"));
  // Time off still wins.
  await b.addTimeOff(db, admin, 1, { start_date: "2026-11-22", end_date: "2026-11-22" });
  assert.equal((await b.getAvailability(db, 1, "2026-11-22", NOW)).slots.length, 0);
});

test("text-your-barber: normal booking auto-approved at the deadline nudges customer; barber contact in texts", async () => {
  const db = await setup();
  await b.updateBarber(db, admin, 1, { phone: "555-777-0001" });
  const app = await book(db, { date: "2026-11-10", time: "18:00" });
  assert.match((await msgs(db, "received"))[0].body, /Your barber: Marcus, 555-777-0001/);
  const in59 = Date.UTC(2026, 10, 10, 23, 1);
  const r = await b.runDueJobs(db, in59);
  assert.deepEqual([r.auto_approved, r.nudged], [1, 1]);
  assert.equal((await b.lookupAppointment(db, app.ref, "5551234567", in59)).status, "confirmed");
  assert.match((await msgs(db, "text_your_barber"))[0].body, /hasn't confirmed personally — please text Marcus directly at 555-777-0001/);

  // Barber confirmed in time → no nudge.
  const app2 = await book(db, { date: "2026-11-10", time: "17:00" });
  await b.updateAppointment(db, marcus, await idOf(db, app2.ref), { status: "confirmed" }, NOW);
  assert.equal((await b.runDueJobs(db, Date.UTC(2026, 10, 10, 22, 1))).nudged, 0);
  assert.match((await msgs(db, "confirmed"))[0].body, /Your barber: Marcus/);
});

test("staff moves respect double-booking", async () => {
  const db = await setup();
  await book(db, { time: "14:00", barber_id: 2 });
  const mine = await book(db, { time: "14:00", barber_id: 1 });
  await expectHttp(b.updateAppointment(db, marcus, await idOf(db, mine.ref), { barber_id: 2 }, NOW), 409);
  await expectHttp(b.updateAppointment(db, admin, await idOf(db, mine.ref), { time: "14:00", barber_id: 2 }, NOW), 409);
});

test("shop details are settings: name in texts and emails, shorter name for texts, env fallback", async () => {
  const db = await setup();
  const saved = process.env.SHOP_NAME;
  delete process.env.SHOP_NAME;
  assert.equal((await b.getPublicSettings(db)).shop_name, "Barbershop");
  process.env.SHOP_NAME = "Corner Cuts";
  assert.equal((await b.getPublicSettings(db)).shop_name, "Corner Cuts");

  await book(db);
  assert.match((await msgs(db, "received"))[0].body, /^Corner Cuts: We got your request/);

  await b.updateSetting(db, admin, "shop_name", "Most Faded Barbershop");
  await b.updateSetting(db, admin, "shop_phone", "(312) 555-0100");
  await b.updateSetting(db, admin, "shop_address", "123 Main St, Chicago");
  const pub = await b.getPublicSettings(db);
  assert.deepEqual([pub.shop_name, pub.shop_phone, pub.shop_address], ["Most Faded Barbershop", "(312) 555-0100", "123 Main St, Chicago"]);
  await book(db, { time: "15:00" });
  assert.match((await msgs(db, "received"))[0].body, /^Most Faded Barbershop: /);

  await b.updateSetting(db, admin, "shop_sms_name", "Most Faded");
  assert.equal("shop_sms_name" in pub, false); // admin only
  assert.equal((await b.getAdminSettings(db, admin)).shop_sms_name, "Most Faded");
  await book(db, { time: "16:00" });
  assert.match((await msgs(db, "received"))[0].body, /^Most Faded: /);

  process.env.PUBLIC_URL = "https://mostfaded.example";
  await b.updateSetting(db, admin, "admin_email", "owner@example.com");
  const sent: { subject: string; text: string }[] = [];
  await b.requestPasswordReset(db, { email: "owner@example.com" }, async (_to, subject, text) => { sent.push({ subject, text }); }, NOW);
  assert.equal(sent[0].subject, "Most Faded Barbershop: reset your password");
  assert.match(sent[0].text, /admin account at Most Faded Barbershop/);

  await b.updateSetting(db, admin, "shop_phone", "");
  assert.equal((await b.getPublicSettings(db)).shop_phone, "");
  await expectHttp(b.updateSetting(db, admin, "shop_phone", "12"), 400);
  await expectHttp(b.updateSetting(db, admin, "shop_name", "x".repeat(61)), 400);
  await expectHttp(b.updateSetting(db, marcus, "shop_name", "Mine"), 403);
  if (saved === undefined) delete process.env.SHOP_NAME; else process.env.SHOP_NAME = saved;
});

test("SMS consent: customers who don't tick the box get no texts; staff still do", async () => {
  const db = await setup();
  await b.updateBarber(db, admin, 1, { phone: "555-777-0001" });
  const app = await book(db, { sms_consent: false, date: "2026-11-12", time: "10:00" });
  assert.equal(app.sms_consent, false);
  assert.equal((await msgs(db)).filter((m: any) => m.to_role === "customer").length, 0);
  assert.equal((await msgs(db, "new_request")).length, 1); // barber still told
  await b.updateAppointment(db, marcus, await idOf(db, app.ref), { status: "confirmed" }, NOW);
  await b.runDueJobs(db, NOW + 25 * H);
  assert.equal((await msgs(db)).filter((m: any) => m.to_role === "customer").length, 0);
  assert.equal((await book(db, { time: "15:00" })).sms_consent, true);
  assert.equal((await msgs(db)).filter((m: any) => m.to_role === "customer").length, 1);
});

test("a real shop starts with no sample barbers; untouched samples from earlier versions are removed", async () => {
  const db = await setup(); // has the 3 samples
  await b.updateBarber(db, admin, 2, { phone: "555-777-0002" }); // Devon has been set up, so keeps
  await book(db, { barber_id: 3 }); // Jay has a booking, so keeps
  delete process.env.SEED_SAMPLE_BARBERS;
  try {
    await b.initDb(db);
    assert.deepEqual((await b.listBarbers(db, null)).map((x: any) => x.name), ["Devon", "Jay"]);
    const fresh = await setup();
    assert.equal((await b.listBarbers(fresh, null)).length, 0);
  } finally {
    process.env.SEED_SAMPLE_BARBERS = "1";
  }
});

test("shop policies, SMS terms and privacy policy use the shop's details; policies are editable", async () => {
  const db = await setup();
  await b.updateSetting(db, admin, "shop_name", "Most Faded Barbershop");
  await b.updateSetting(db, admin, "shop_phone", "+1 224 360 0193");
  await b.updateSetting(db, admin, "shop_address", "549 N Lake St, Mundelein, IL 60060");
  await b.updateSetting(db, admin, "premium_fee", "30");
  let p = await b.getPolicies(db);
  assert.match(p.policies, /cancel online up to 2 hours before/);
  assert.match(p.policies, /premium fee of \$30/);
  assert.match(p.policies, /call us at \+1 224 360 0193/);
  assert.doesNotMatch(p.policies + p.sms_terms + p.privacy, /\{\w+\}/); // no placeholders left
  assert.match(p.sms_terms, /Reply STOP/);
  assert.match(p.sms_terms, /Message and data rates may apply/);
  assert.match(p.privacy, /Most Faded Barbershop, 549 N Lake St, Mundelein, IL 60060\. Phone: \+1 224 360 0193\./);
  assert.match(p.privacy, /No mobile information will be shared with third parties or affiliates for marketing/);

  // The admin sees the starter policies to edit, and can replace them.
  assert.match((await b.getAdminSettings(db, admin)).shop_policies, /^# Booking/);
  await b.updateSetting(db, admin, "shop_policies", "# Walk-ins\r\n- Walk-ins welcome when a chair is free.");
  p = await b.getPolicies(db);
  assert.equal(p.policies, "# Walk-ins\n- Walk-ins welcome when a chair is free.");
  await b.updateSetting(db, admin, "shop_policies", ""); // back to the starter set
  assert.match((await b.getPolicies(db)).policies, /^# Booking/);
  await expectHttp(b.updateSetting(db, admin, "shop_policies", "x".repeat(10001)), 400);
});

test("services and tagline: settings, with environment values as the starting point", async () => {
  const db = await setup();
  process.env.SHOP_SERVICES = "Men's Haircut; Beard Trim ;;Head Shave";
  process.env.SHOP_TAGLINE = "Look sharp.";
  try {
    let pub = await b.getPublicSettings(db);
    assert.equal(pub.shop_services, "Men's Haircut\nBeard Trim\nHead Shave");
    assert.equal(pub.shop_tagline, "Look sharp.");
    await b.updateSetting(db, admin, "shop_services", " Men's Haircut \n\nHot Towel Shave\n");
    pub = await b.getPublicSettings(db);
    assert.equal(pub.shop_services, "Men's Haircut\nHot Towel Shave");
  } finally {
    delete process.env.SHOP_SERVICES;
    delete process.env.SHOP_TAGLINE;
  }
});

test("the business that sends the texts is named in the terms and privacy policy", async () => {
  const db = await setup();
  const saved = process.env.SHOP_NAME;
  delete process.env.SHOP_NAME;
  assert.equal((await b.getPolicies(db)).ready, false); // no shop name yet: pages say they aren't ready
  assert.equal((await b.getAdminSettings(db, admin)).shop_name_set, "");
  if (saved !== undefined) process.env.SHOP_NAME = saved;
  await b.updateSetting(db, admin, "shop_name", "Most Faded Barbershop");
  let p = await b.getPolicies(db);
  assert.equal(p.ready, true);
  assert.match(p.sms_terms, /These texts are sent by Most Faded Barbershop\./);
  assert.match(p.privacy, /run by Most Faded Barbershop\./);

  process.env.SHOP_LEGAL_NAME = "Nextekhub";
  try {
    assert.equal((await b.getPublicSettings(db)).shop_legal_name, "Nextekhub");
    p = await b.getPolicies(db);
    assert.match(p.sms_terms, /These texts are sent by Nextekhub on behalf of Most Faded Barbershop\./);
    assert.match(p.privacy, /run by Nextekhub for Most Faded Barbershop\./);
    // Another shop on the same code sets its own.
    await b.updateSetting(db, admin, "shop_legal_name", "Corner Cuts LLC");
    assert.match((await b.getPolicies(db)).sms_terms, /sent by Corner Cuts LLC on behalf of Most Faded Barbershop/);
  } finally {
    delete process.env.SHOP_LEGAL_NAME;
  }
});

test("Terms page: the operator's own terms with an SMS section, linking to the shop's text terms; plain HTML", async () => {
  const db = await setup();
  await b.updateSetting(db, admin, "shop_name", "Most Faded Barbershop");
  await b.updateSetting(db, admin, "shop_phone", "+1 224 360 0193");
  let html = await b.getPolicyHtml(db, "terms");
  assert.match(html, /<h1>Terms and Conditions<\/h1>/); // the shop runs it: no operator
  assert.doesNotMatch(html, /Nextekhub/);

  await b.updateSetting(db, admin, "shop_legal_name", "Nextekhub");
  await b.updateSetting(db, admin, "shop_legal_email", "Hello@Nextekhub.example");
  html = await b.getPolicyHtml(db, "terms");
  assert.match(html, /<h1>Nextekhub Terms and Conditions<\/h1>/);
  assert.match(html, /Nextekhub builds websites and online booking sites for businesses\./);
  assert.match(html, /<h2>Nextekhub text messages \(SMS\)<\/h2>/);
  assert.match(html, /Reply STOP to any text to stop getting them\. Reply HELP for help\./);
  assert.match(html, /<a href="\/sms-terms">Text message terms<\/a>/);
  assert.match(html, /Nextekhub: hello@nextekhub\.example\./);
  assert.doesNotMatch(html, /\{\w+\}/);

  // Every page is a full document with the shop's name, readable without JavaScript.
  for (const page of b.POLICY_PAGES) {
    const h = await b.getPolicyHtml(db, page);
    assert.match(h, /^<!doctype html>/);
    assert.match(h, /<title>[^<]+ · Most Faded Barbershop<\/title>/);
    assert.doesNotMatch(h, /<script/);
    // The logo at the top leads home, with a back link beside it.
    assert.match(h, /<header>\s*<a class="logo" href="\/"[^>]*><span class="mark"><svg/);
    assert.match(h, /<a class="back" href="\/">&larr; Back to booking<\/a>/);
  }
  assert.match(await b.getPolicyHtml(db, "sms-terms"), /These texts are sent by Nextekhub on behalf of Most Faded Barbershop\./);

  // Text from settings is escaped.
  await b.updateSetting(db, admin, "shop_policies", "# Rules\n- <b>No</b> [bad](javascript:alert(1)) links");
  const pol = await b.getPolicyHtml(db, "policies");
  assert.match(pol, /&lt;b&gt;No&lt;\/b&gt; \[bad\]\(javascript:alert\(1\)\) links/);
  await expectHttp(b.updateSetting(db, admin, "shop_legal_email", "nope"), 400);
});

test("policy pages show a notice instead of a generic name until the shop's name is set", async () => {
  const db = await setup();
  const saved = process.env.SHOP_NAME;
  delete process.env.SHOP_NAME;
  try {
    const h = await b.getPolicyHtml(db, "sms-terms");
    assert.match(h, /isn't ready yet/);
    assert.doesNotMatch(h, /sent by/);
  } finally {
    if (saved !== undefined) process.env.SHOP_NAME = saved;
  }
});

test("barbers can have several specialties, or all services", async () => {
  const db = await setup();
  const find = async (id: number) => (await b.listBarbers(db, admin)).find((x: any) => x.id === id);

  // A barber saved with one specialty (as before this change) reads as a list of one.
  const marcusBefore = await find(1);
  assert.equal(marcusBefore.all_services, false);
  assert.equal(marcusBefore.specialties.length, 1);
  assert.equal(marcusBefore.specialty, marcusBefore.specialties[0]);

  // Several, with blanks and repeats dropped.
  const { id } = await b.createBarber(db, admin, { name: "Kim", specialties: ["Men's Haircut", " Beard  Trim ", "", "men's haircut"] });
  let kim = await find(id);
  assert.deepEqual(kim.specialties, ["Men's Haircut", "Beard Trim"]);
  assert.equal(kim.specialty, "Men's Haircut, Beard Trim");
  assert.equal(kim.all_services, false);

  // All services.
  await b.updateBarber(db, admin, id, { all_services: true });
  kim = await find(id);
  assert.equal(kim.all_services, true);
  assert.deepEqual(kim.specialties, []);
  assert.equal(kim.specialty, "All services");
  assert.equal((await b.listBarbers(db, null)).find((x: any) => x.id === id).specialty, "All services"); // public list too

  // Other changes leave specialties alone.
  await b.updateBarber(db, admin, id, { phone: "555-777-0009" });
  assert.equal((await find(id)).all_services, true);

  // Back to a list; the older single-value form still works.
  await b.updateBarber(db, admin, id, { all_services: false, specialties: ["Head Shave"] });
  assert.deepEqual((await find(id)).specialties, ["Head Shave"]);
  await b.updateBarber(db, admin, id, { specialty: "Hot Towel Shave" });
  assert.deepEqual((await find(id)).specialties, ["Hot Towel Shave"]);

  // At least one is needed, and each must be sensible.
  await expectHttp(b.createBarber(db, admin, { name: "Lee" }), 400);
  await expectHttp(b.createBarber(db, admin, { name: "Lee", specialties: [] }), 400);
  await expectHttp(b.createBarber(db, admin, { name: "Lee", specialties: ["  "] }), 400);
  await expectHttp(b.createBarber(db, admin, { name: "Lee", specialties: ["x".repeat(101)] }), 400);
  await expectHttp(b.createBarber(db, admin, { name: "Lee", specialties: [5] }), 400);
  await expectHttp(b.createBarber(db, admin, { name: "Lee", specialties: Array.from({ length: 21 }, (_, i) => `S${i}`) }), 400);
  await expectHttp(b.updateBarber(db, admin, id, { all_services: false, specialties: [] }), 400);
  await expectHttp(b.updateBarber(db, marcus, 1, { all_services: true }), 403);
  assert.deepEqual((await find(id)).specialties, ["Hot Towel Shave"]);
});

test("TT-040: each barber's private calendar link lists their bookings, without the customer's phone", async () => {
  const db = await setup();
  const tokenOf = (path: string) => path.replace(/^\/calendar\//, "").replace(/\.ics$/, "");

  // Made on first ask, the same after that; own link only, or admin.
  const link = await b.getCalendarLink(db, marcus, 1);
  assert.match(link.path, /^\/calendar\/[A-Za-z0-9_-]{43}\.ics$/);
  assert.equal((await b.getCalendarLink(db, marcus, 1)).path, link.path);
  assert.equal((await b.getCalendarLink(db, admin, 1)).path, link.path);
  await expectHttp(b.getCalendarLink(db, devon, 1), 403);
  await expectHttp(b.getCalendarLink(db, null, 1), 401);
  await expectHttp(b.resetCalendarLink(db, devon, 1), 403);
  assert.notEqual((await b.getCalendarLink(db, devon, 2)).path, link.path);
  // The secret isn't in the barber list.
  assert.ok(!JSON.stringify(await b.listBarbers(db, admin)).includes(tokenOf(link.path)));

  const sam = await book(db, { customer_name: "Sam Smith" });
  await book(db, { customer_name: "Other Person", barber_id: 2 });
  let feed = await b.calendarFeed(db, tokenOf(link.path), NOW);
  assert.match(feed, /^BEGIN:VCALENDAR\r\n/);
  assert.match(feed, /END:VCALENDAR\r\n$/);
  assert.ok(feed.split("\r\n").every(line => Buffer.byteLength(line) <= 75));
  const unfolded = feed.replace(/\r\n /g, "");
  assert.equal(unfolded.match(/BEGIN:VEVENT/g)?.length, 1); // Devon's booking isn't in Marcus's calendar
  assert.match(unfolded, new RegExp(`UID:booking-${sam.ref}@trimtime`));
  assert.match(unfolded, /DTSTART:20261111T200000Z/); // 2 PM Chicago
  assert.match(unfolded, /DTEND:20261111T210000Z/);
  assert.match(unfolded, /SUMMARY:Sam \(needs approval\)/);
  assert.match(unfolded, /STATUS:TENTATIVE/);
  assert.ok(!unfolded.includes("Smith"));
  assert.ok(!unfolded.includes("4567"));

  // Approved: confirmed in the calendar.
  const id = await idOf(db, sam.ref);
  await b.updateAppointment(db, marcus, id, { status: "confirmed" }, NOW);
  feed = (await b.calendarFeed(db, tokenOf(link.path), NOW)).replace(/\r\n /g, "");
  assert.match(feed, /SUMMARY:Sam\r\n/);
  assert.match(feed, /STATUS:CONFIRMED/);

  // Cancelled in TrimTime: gone from the calendar.
  await b.updateAppointment(db, marcus, id, { status: "cancelled" }, NOW);
  assert.ok(!(await b.calendarFeed(db, tokenOf(link.path), NOW)).includes("BEGIN:VEVENT"));

  // A new link stops the old one working.
  const fresh = await b.resetCalendarLink(db, marcus, 1);
  assert.notEqual(fresh.path, link.path);
  await expectHttp(b.calendarFeed(db, tokenOf(link.path), NOW), 404);
  assert.match(await b.calendarFeed(db, tokenOf(fresh.path), NOW), /BEGIN:VCALENDAR/);

  // Made-up or malformed links find nothing.
  await expectHttp(b.calendarFeed(db, "x".repeat(43), NOW), 404);
  await expectHttp(b.calendarFeed(db, "", NOW), 404);
  await expectHttp(b.calendarFeed(db, "../etc", NOW), 404);
  await expectHttp(b.calendarFeed(db, undefined, NOW), 404);

  // Removing a barber removes their link too.
  await b.deleteBarber(db, admin, 1, { action: "cancel" }, NOW);
  await expectHttp(b.calendarFeed(db, tokenOf(fresh.path), NOW), 404);
});

test("TT-047: a barber's own working days open on their calendar, whatever the shop's opening hours say", async () => {
  const db = await setup();
  // Shop text says Tue–Sat; Marcus also works Mondays 10–2. Monday 2026-11-16 opens for him only.
  await b.updateBarberAvailability(db, admin, 1, { schedule: { ...b.DEFAULT_SCHEDULE, "1": { start: "10:00", end: "14:00" } } });
  const days = await b.getAvailableDays(db, 1, NOW);
  assert.equal(days.open_dates.includes("2026-11-16"), true);
  assert.deepEqual(days.schedule["1"], { start: "10:00", end: "14:00" });
  assert.deepEqual((await b.getAvailability(db, 1, "2026-11-16", NOW)).slots.map((x: any) => x.time), ["10:00", "11:00", "12:00", "13:00"]);
  assert.equal((await b.getAvailableDays(db, 2, NOW)).open_dates.includes("2026-11-16"), false);
  assert.deepEqual((await b.listBarbers(db, null)).find((x: any) => x.id === 1).schedule["1"], { start: "10:00", end: "14:00" });
  assert.deepEqual(days.premium_dates, []);

  // A barber taking premium requests: Sundays (off) have premium times only and are marked; working days aren't.
  await b.updateBarberAvailability(db, admin, 1, { accepts_premium: true });
  const premiumDays = await b.getAvailableDays(db, 1, NOW);
  assert.equal(premiumDays.premium_dates.includes("2026-11-15"), true);
  assert.equal(premiumDays.premium_dates.includes("2026-11-16"), false);
  assert.ok(premiumDays.premium_dates.every((d: string) => premiumDays.open_dates.includes(d)));

  // The barber picks which days off take premium requests: Monday off + premium, Sunday closed.
  await b.updateBarberAvailability(db, admin, 1, { schedule: b.DEFAULT_SCHEDULE, premium_days: [1] });
  assert.deepEqual((await b.getBarberAvailability(db, admin, 1)).premium_days, [1]);
  const mon = await b.getAvailability(db, 1, "2026-11-16", NOW);
  assert.equal(mon.slots.length, 14);
  assert.ok(mon.slots.every((x: any) => x.kind === "premium"));
  assert.match((await b.getAvailability(db, 1, "2026-11-15", NOW)).message!, /doesn't work that day/);
  const picked = await b.getAvailableDays(db, 1, NOW);
  assert.equal(picked.premium_dates.includes("2026-11-16"), true);
  assert.equal(picked.open_dates.includes("2026-11-15"), false);
  // Booking a Monday premium time needs the fee accepted and goes to the barber for approval.
  await expectHttp(book(db, { date: "2026-11-16", time: "10:00" }), 400);
  const req: any = await book(db, { date: "2026-11-16", time: "10:00", premium_ack: true });
  assert.ok(req);
  assert.deepEqual((await b.listBarbers(db, null)).find((x: any) => x.id === 1).premium_days, [1]);
  // Barbers who don't take premium get nothing on days off, whatever their premium days say.
  await b.updateBarberAvailability(db, admin, 1, { accepts_premium: false });
  assert.equal((await b.getAvailability(db, 1, "2026-11-16", NOW)).slots.length, 0);
  await expectHttp(b.updateBarberAvailability(db, admin, 1, { premium_days: [7] }), 400);
});

test("customer cancels: they get a text with a link to book again, only if they opted in", async () => {
  const db = await setup();
  await b.updateBarber(db, admin, 1, { phone: "555-777-0001" });
  process.env.PUBLIC_URL = "https://mostfaded.example/";
  try {
    const opted = await book(db, { date: "2026-11-12", time: "10:00" });
    await b.cancelByCustomer(db, opted.ref, "5551234567", NOW);
    const sent = await msgs(db, "cancelled");
    const toCustomer = sent.filter((m: any) => m.to_role === "customer");
    assert.equal(toCustomer.length, 1);
    assert.match(toCustomer[0].body, /Your appointment Thu, Nov 12, 10:00 AM with \w+ is cancelled, as you asked\. Book again anytime: https:\/\/mostfaded\.example$/);
    assert.equal(sent.filter((m: any) => m.to_role === "barber").length, 1);

    const quiet = await book(db, { date: "2026-11-12", time: "11:00", sms_consent: false });
    await b.cancelByCustomer(db, quiet.ref, "5551234567", NOW);
    assert.equal((await msgs(db, "cancelled")).filter((m: any) => m.to_role === "customer").length, 1);
    assert.equal((await msgs(db, "cancelled")).filter((m: any) => m.to_role === "barber").length, 2);
  } finally {
    delete process.env.PUBLIC_URL;
  }
  const db2 = await setup();
  const plain = await book(db2, { date: "2026-11-12", time: "10:00" });
  await b.cancelByCustomer(db2, plain.ref, "5551234567", NOW);
  assert.match((await msgs(db2, "cancelled")).find((m: any) => m.to_role === "customer").body, /Book again anytime on our booking site\.$/);
});

test("staff cancel texts the customer, but not for a booking whose time has passed", async () => {
  const db = await setup();
  const soon = await book(db, { date: "2026-11-11", time: "14:00" });
  await b.updateAppointment(db, admin, await idOf(db, soon.ref), { status: "cancelled" }, NOW);
  assert.equal((await msgs(db, "cancelled")).filter((m: any) => m.to_role === "customer").length, 1);

  const past = await book(db, { date: "2026-11-11", time: "15:00" });
  const later = Date.UTC(2026, 10, 11, 22, 0); // 4 PM Chicago, an hour after it
  await b.updateAppointment(db, admin, await idOf(db, past.ref), { status: "cancelled" }, later);
  assert.equal((await msgs(db, "cancelled")).filter((m: any) => m.to_role === "customer").length, 1);
});
