import express from "express";
import { createServer as createViteServer } from "vite";
import path from "path";
import { fileURLToPath } from "url";
import * as booking from "./server/booking.ts";
import { HttpError, UniqueViolation } from "./server/booking.ts";
import { openFromEnv } from "./server/db.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Database: Cloud SQL PostgreSQL when DATABASE_URL is set, otherwise a local
// SQLite file (development only; wiped on every Cloud Run deploy). TT-001.
const db = openFromEnv();

// Wraps a route so thrown HttpErrors become JSON error responses.
const handle = (fn: (req: express.Request) => unknown, status = 200) =>
  async (req: express.Request, res: express.Response) => {
    try {
      const result = await fn(req);
      res.status(status).json(result ?? { success: true });
      deliver(); // send any SMS the request queued
    } catch (err) {
      if (err instanceof HttpError) {
        res.status(err.status).json({ error: err.message });
      } else if (err instanceof UniqueViolation) {
        res.status(409).json({ error: "That was just changed by someone else. Please refresh and try again." });
      } else {
        console.error(err);
        res.status(500).json({ error: "Something went wrong" });
      }
    }
  };

// SMS delivery: Twilio when TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and
// TWILIO_FROM are set; otherwise messages are only logged (status 'not_sent').
const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM } = process.env;
const smsSender: booking.SmsSender | null = TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN && TWILIO_FROM
  ? async (to, body) => {
      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`, {
        method: "POST",
        headers: {
          Authorization: "Basic " + Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString("base64"),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ To: to, From: TWILIO_FROM, Body: body }),
      });
      if (!res.ok) throw new Error(`Twilio ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
  : null;
console.log(smsSender ? "SMS: sending via Twilio" : "SMS: not configured, messages are logged only");

// Email (password reset links): Resend when RESEND_API_KEY and EMAIL_FROM are
// set. Without them there's no "Forgot password?": the admin resets barbers'
// passwords in Manage Barbers, and the admin password is reset from Google
// Cloud with ADMIN_PASSWORD_HASH (docs/LAUNCH-SETUP.md).
const { RESEND_API_KEY, EMAIL_FROM } = process.env;
const emailSender: booking.EmailSender | null = RESEND_API_KEY && EMAIL_FROM
  ? async (to, subject, text) => {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: EMAIL_FROM, to: [to], subject, text }),
      });
      if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
  : null;
console.log(emailSender ? "Email: sending via Resend" : "Email: not configured, so password reset by email is off");
if (!process.env.PUBLIC_URL) console.warn("PUBLIC_URL is not set, so reminder texts can't include a link to confirm");

let delivering = false;
const deliver = () => {
  if (delivering) return;
  delivering = true;
  booking.deliverQueued(db, smsSender).catch(err => console.error("SMS delivery failed", err)).finally(() => { delivering = false; });
};

// Time-based rules (auto-approve at the deadline, warnings, attendance
// reminders). Cloud Run may pause idle instances, so they also run on API
// traffic and via POST /api/jobs/run (for Cloud Scheduler, see TT-027).
let lastJobRun = 0;
const runJobs = async () => {
  lastJobRun = Date.now();
  try { await booking.runDueJobs(db); } catch (err) { console.error("Scheduled jobs failed", err); }
  deliver();
};
setInterval(() => void runJobs(), 60_000).unref();

// A customer finds their booking by code + phone, or by the link in their reminder text.
const customerKey = (req: express.Request): [unknown, unknown] =>
  req.body?.link ? [req.body.link, undefined] : [req.body?.ref, req.body?.phone ?? ""];
const userOf = (req: express.Request) => booking.verifyToken(db, req.headers.authorization);
const idOf = (req: express.Request) => Number(req.params.id);

async function startServer() {
  const app = express();

  // 🛠️ DYNAMIC PORT: Cloud Run will provide this via environment variable
  const PORT = process.env.PORT || 3000;

  // Create tables and add new columns before taking any traffic.
  await booking.initDb(db);

  app.use(express.json());

  // The staff sign-in page isn't linked from customer pages; this also asks
  // search engines not to list it. (Not a lock: the passwords are the lock.)
  app.use((req, res, next) => {
    if (req.path === "/staff" || req.path.startsWith("/staff/")) res.set("X-Robots-Tag", "noindex, nofollow");
    next();
  });
  app.use("/api", (req, res, next) => {
    // Staff data isn't kept in the browser's cache, so it can't be shown again after signing out.
    res.set("Cache-Control", "no-store");
    if (Date.now() - lastJobRun > 60_000) void runJobs();
    next();
  });

  app.get("/api/health", (req, res) => {
    res.json({ status: "ok", env: process.env.NODE_ENV || "development" });
  });

  // Settings
  // password_reset_email tells the sign-in screen whether to offer "Forgot password?".
  const withEmailFlag = (settings: Record<string, string>) => ({ ...settings, password_reset_email: emailSender ? "1" : "" });
  app.get("/api/settings", handle(async () => withEmailFlag(await booking.getPublicSettings(db))));
  // Shop policies, SMS terms and privacy policy (public pages).
  app.get("/api/policies", handle(() => booking.getPolicies(db)));
  // The same pages as plain HTML at their own addresses, readable without JavaScript.
  for (const page of booking.POLICY_PAGES) {
    app.get(`/${page}`, async (req, res) => {
      try {
        res.type("html").send(await booking.getPolicyHtml(db, page));
      } catch (err) {
        console.error(err);
        res.status(500).send("Something went wrong");
      }
    });
  }
  app.get("/api/settings/admin", handle(async req => withEmailFlag(await booking.getAdminSettings(db, await userOf(req)))));
  app.post("/api/settings", handle(async req => booking.updateSetting(db, await userOf(req), req.body?.key, req.body?.value)));

  // Staff sign-in
  app.post("/api/auth/login", handle(req => booking.login(db, req.body)));
  app.get("/api/auth/me", handle(async req => {
    const user = await userOf(req);
    if (!user) throw new HttpError(401, "Please sign in");
    return user;
  }));
  // Sign out: ends this session on the server, not just in the browser.
  app.post("/api/auth/logout", handle(req => booking.logout(db, req.headers.authorization)));

  // The signed-in admin changes the admin password (answers with a new session token).
  app.post("/api/auth/password", handle(async req => booking.changeAdminPassword(db, await userOf(req), req.body)));

  // Forgotten password: email a one-time reset link, then set a new password with it.
  app.post("/api/auth/forgot", handle(req => booking.requestPasswordReset(db, req.body, emailSender)));
  app.post("/api/auth/reset", handle(req => booking.resetPassword(db, req.body)));

  // Customer booking (no sign-in; a booking is identified by its code + phone number)
  app.post("/api/appointments", handle(req => booking.createAppointment(db, req.body), 201));
  app.post("/api/bookings/lookup", handle(req => booking.lookupAppointment(db, ...customerKey(req))));
  app.post("/api/bookings/cancel", handle(req => booking.cancelByCustomer(db, ...customerKey(req))));
  app.post("/api/bookings/confirm", handle(req => booking.confirmAttendance(db, ...customerKey(req))));

  // Staff appointment management (admin: all; barber: own only)
  app.get("/api/appointments", handle(async req => booking.listAppointments(db, await userOf(req))));
  app.patch("/api/appointments/:id", handle(async req => booking.updateAppointment(db, await userOf(req), idOf(req), req.body)));
  app.delete("/api/appointments/:id", handle(async req => booking.deleteAppointment(db, await userOf(req), idOf(req))));

  // Open slots for one barber on one date (customer booking form)
  app.get("/api/availability", handle(req => booking.getAvailability(db, req.query.barber_id, req.query.date)));
  // Days a customer can pick for one barber (booking calendar)
  app.get("/api/availability/days", handle(req => booking.getAvailableDays(db, req.query.barber_id)));

  // Barber availability (barber: own; admin: anyone)
  app.get("/api/barbers/:id/availability", handle(async req => booking.getBarberAvailability(db, await userOf(req), idOf(req))));
  app.put("/api/barbers/:id/availability", handle(async req => booking.updateBarberAvailability(db, await userOf(req), idOf(req), req.body)));
  app.post("/api/barbers/:id/time-off", handle(async req => booking.addTimeOff(db, await userOf(req), idOf(req), req.body), 201));
  app.delete("/api/barbers/:id/time-off/:timeOffId", handle(async req =>
    booking.removeTimeOff(db, await userOf(req), idOf(req), Number(req.params.timeOffId))));

  // Barbers (list is public for the booking form; changes are admin-only)
  app.get("/api/barbers", handle(async req => booking.listBarbers(db, await userOf(req))));
  app.post("/api/barbers", handle(async req => booking.createBarber(db, await userOf(req), req.body), 201));
  app.patch("/api/barbers/:id", handle(async req => booking.updateBarber(db, await userOf(req), idOf(req), req.body)));
  app.delete("/api/barbers/:id", handle(async req => booking.deleteBarber(db, await userOf(req), idOf(req), req.body)));

  // Calendar link (TT-040): barber sees their own, admin anyone's; a new link stops the old one.
  app.get("/api/barbers/:id/calendar", handle(async req => booking.getCalendarLink(db, await userOf(req), idOf(req))));
  app.post("/api/barbers/:id/calendar/reset", handle(async req => booking.resetCalendarLink(db, await userOf(req), idOf(req))));

  // The calendar feed itself, which Apple Calendar, Google Calendar or Outlook
  // subscribes to. No sign-in: the secret in the address is the key.
  app.get("/calendar/:file", async (req, res) => {
    res.set("X-Robots-Tag", "noindex, nofollow");
    res.set("Cache-Control", "no-cache, private");
    res.set("Referrer-Policy", "no-referrer");
    try {
      const token = req.params.file.replace(/\.ics$/, "");
      const body = await booking.calendarFeed(db, token);
      res.type("text/calendar; charset=utf-8");
      res.set("Content-Disposition", 'inline; filename="trimtime.ics"');
      res.send(body);
    } catch (err) {
      if (err instanceof HttpError) {
        res.status(err.status).type("text/plain").send(err.message);
      } else {
        console.error(err);
        res.status(500).type("text/plain").send("Something went wrong");
      }
    }
  });

  // SMS log (admin)
  app.get("/api/messages", handle(async req => booking.listMessages(db, await userOf(req))));

  // For Cloud Scheduler: runs the time-based rules. Requires JOB_TOKEN.
  app.post("/api/jobs/run", async (req, res) => {
    if (!process.env.JOB_TOKEN || req.headers["x-job-token"] !== process.env.JOB_TOKEN) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    await runJobs();
    // Send the texts before answering: once it has answered, Cloud Run can
    // pause the app before a background send finishes.
    try { await booking.deliverQueued(db, smsSender); } catch (err) { console.error("SMS delivery failed", err); }
    res.json({ success: true });
  });

  // Vite middleware for development / Static files for production
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    // In production (Cloud Run), serve the built files from the 'dist' folder
    const distPath = path.join(__dirname, "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  // 🛠️ BIND TO 0.0.0.0: Required for Cloud Run to route traffic to your container
  app.listen(Number(PORT), "0.0.0.0", () => {
    console.log(`>>> Server is running on port ${PORT} <<<`);
  });
}

startServer().catch(err => {
  console.error("Failed to start server:", err);
});
