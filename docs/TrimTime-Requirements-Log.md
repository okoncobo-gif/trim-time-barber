# TrimTime — Requirements & Decisions Log

Working notes for the BRD. Ticket IDs refer to `TrimTime-Tracker.xlsx`. Last updated 2026-12-28.

**Status: MVP live since 2026-12-24** for Most Faded Barbershop, on the Cloud Run address (a shop-named address is post-MVP). The owner's test booking worked end to end that day: the barber got the new booking text and the customer got the "pending barber confirmation" text. What shipped is in the change history below; what comes next is under Post-MVP follow-ups.

**Since launch (2026-12-25 to 2026-12-27):** reminder texts link straight to a confirm button, texts send reliably from the scheduled job, each barber's own hours and premium days off show at booking, premium times stand apart, and customers get a text when they cancel online. The owner tested these live on 2026-12-27: reminder with confirm link, confirm, cancel, and the customer and barber cancellation texts all worked.

## Product
Online booking for a barbershop: customers book a barber and time slot; barbers approve and manage their own bookings; the admin manages the whole shop.

- **Hosting:** Google Cloud Run, us-central1. Every merge to `main` in GitHub (`okoncobo-gif/trim-time-barber`) deploys automatically (TT-011).
- **Shop time zone:** America/Chicago (owner confirmed, Q4).

## Roles
| Role | Can do |
|---|---|
| Customer (no account) | Book (normal or premium); look up a booking with code + phone; cancel ≥2h before; confirm attendance within 24h of the appointment |
| Barber (own login) | See only their own bookings; approve, cancel, reschedule; move a booking to another barber; set their weekly hours, time off, booking window and premium opt-in; add their bookings to Apple Calendar with their calendar link (TT-040) |
| Admin | Everything a barber can do, for all bookings; edit customer details; delete bookings; add/remove barbers and set their passwords and mobiles; shop settings; SMS log |

The admin password is changed in Settings or set from Google Cloud with ADMIN_PASSWORD_HASH (docs/ADMIN-PASSWORD.md). The default `admin` was replaced on 2026-12-24. Until email is set up, the admin resets barbers' passwords and there is no "Forgot password?". Further hardening is post-MVP (TT-019).

Staff sign out with the **Sign out** button at the top of every staff page. It ends that session on the server straight away (other devices stay signed in), goes back to the booking page, and Back then shows the sign-in screen, not the dashboard. Sessions also end on their own after 12 hours.

## Booking rules
| Rule | Value | Source |
|---|---|---|
| Earliest a booking can be made | at least 1 hour before the appointment | Owner (TT-013, Q1) |
| Barber selection | required; no "No preference" option | Owner Q3 (TT-024) |
| Customer cancellation | online up to 2 hours before; after that, call the shop | Owner (TT-012) |
| Approval | manual (default) or auto-approve, set by the admin | Owner (TT-015) |
| Unapproved bookings | approved automatically 1 hour before (not premium requests) | Owner Q6 (TT-026) |
| Approval warning | sent to the barber and the admin 3 hours before, if the booking is still unapproved | Owner Q6, Q8 |
| Attendance confirmation | customer confirms they're still coming within 24h of the appointment (SMS reminder). The reminder links straight to the booking with a **Yes, I'm still coming** button (needs `PUBLIC_URL`); staff then see "customer confirmed ✓" | Owner Q1, Q8 (TT-023) |
| Customer doesn't confirm attendance | nothing happens; staff see "customer not confirmed yet" | Owner Q7 |
| Moving a booking to another barber | the new barber must approve it; the customer is texted | Owner Q5 (TT-025) |
| Rescheduling by a barber | the new time stays confirmed; the customer is texted and can cancel and rebook if it doesn't suit them | Owner Q9 |
| Removing a barber | their upcoming bookings are moved to another barber (who approves them) or cancelled | Owner Q3 |
| Slots | hourly start times; normal = inside the barber's weekly hours | Owner (TT-030) |
| Barber weekly hours | set per barber; default Tue–Sat 9 AM–7 PM | Owner (TT-030) |
| Booking window | set per barber; default 30 days ahead | Owner (TT-031); default is an assumption (Q11) |
| Time off | set per barber; blocks new bookings; existing bookings are flagged, not cancelled | Assumption (TT-032, Q14) |
| Double-booking | a barber can't have two active bookings at the same time | TT-004 |
| Premium requests | early/late slots (7–9 AM, 7–9 PM) on working days, for barbers who opt in; flat fee set by the admin (default $25), paid at the shop; customer accepts the fee; never auto-approved | Owner (TT-033); window, fee and payment are assumptions (Q10, Q12, Q13, Q15) |
| Barber hasn't confirmed by 1h before | normal booking: auto-approved, customer asked to text the barber; premium request: stays pending, customer asked to text the barber | Owner (TT-034, Q6) |

## Notifications (SMS — owner Q2)
| Event | Customer | Barber | Admin |
|---|---|---|---|
| Booking request received (manual mode, or any premium request) | ✓ incl. barber mobile | ✓ new request | |
| Booking confirmed (by barber/admin, auto mode, or the deadline) | ✓ | | |
| Booking cancelled by staff (only while the appointment is still ahead) | ✓ | | |
| Booking cancelled by customer | ✓ with a link to book again | ✓ | |
| Booking moved to another barber | ✓ | ✓ (new barber) | |
| Booking rescheduled | ✓ | | |
| Attendance reminder (within 24h) | ✓ | | |
| Still unapproved, 3h before | | ✓ | ✓ |
| Barber hasn't confirmed, 1h before ("text your barber") | ✓ | | |

- **Provider:** Twilio. Texts are logged but not sent until keys are configured (TT-027). US registration is also required (TT-029).
- **Barber and admin phones:** optional; with none set, no text is sent to that person.
- **Customer opt-in:** an unchecked, optional "Get text updates" box on the booking form, with the consent wording and links to the terms, text message terms and privacy policy. Booking works without it. If the customer presses Book without ticking it, they see one reminder ("You won't get a confirmation or reminder text") with **Add text updates**, which takes them to the box to tick themselves, or **Book without texts**.

## Barber hours and shop hours (TT-047)
- **Who decides:** each barber's own weekly hours (Barber Availability) decide which days and times customers can book with them. The shop's "Opening Hours" is display text on the booking page; it never opens or closes times. A barber who works Mondays is bookable on Mondays even though the shop text says Tue to Sat.
- **What customers see:** the shop's opening hours, with a line that some barbers take bookings outside them. After picking a barber, their own hours show under the calendar, with "Each barber sets their own hours, so they can differ from the shop's opening hours."
- **Premium:** for barbers who accept premium: times outside their hours, 7 AM to 9 PM, on their working days, and 7 AM to 9 PM on the days off they tick for premium in Barber Availability (Sunday unless changed, as before, TT-037). Every premium request needs the barber's approval and the fee. Days with premium times only are purple on the calendar, and premium times on the booking form sit in their own purple panel with a star and the fee on each time. Other days off stay closed. Answers Q12 (premium on days off: yes, days the barber chooses).
- **Saving:** changes in Barber Availability count only after **Save availability**. The page says when there are unsaved changes and asks before switching barber.

## Barber calendar (TT-040)
- **What:** each barber has a private calendar link on their staff page. Apple Calendar (also Google Calendar or Outlook) subscribes to it, and their bookings show up there and update by themselves.
- **Shows:** the barber's bookings from 30 days back to a year ahead: customer's first name, time, status (needs approval or confirmed) and booking code. No phone number or surname.
- **One way only:** the calendar is read-only. Barbers approve, move and cancel bookings in TrimTime; a cancelled booking leaves the calendar the next time Apple refreshes it. Blocking time in Apple Calendar doesn't close times in TrimTime (use time off).
- **If the link gets out:** the barber or the admin makes a new link, and the old one stops working. Removing a barber removes their link.

## Open decisions
- **Q10:** premium hours window.
- **Q11:** default booking window.
- **Q13:** premium fee amount, and flat vs per barber.
- **Q14:** what to do with bookings that clash with time off.
- **Q15:** take the premium fee online?

## Launch checklist (MVP, 2026-12-24)
| Item | Status |
|---|---|
| Saved bookings in Cloud SQL PostgreSQL (TT-001) | Done 2026-12-13 (PR #5) |
| Scheduled job for reminders and auto-approval (TT-028) | Running every 5 minutes, confirmed 2026-12-26 |
| `PUBLIC_URL` set, so reminder texts carry the confirm link | Confirmed 2026-12-26 |
| Twilio keys on Cloud Run (TT-027) | Done 2026-12-20 |
| US SMS registration, A2P 10DLC (TT-029) | Approved 2026-12-20 |
| Shop details and policy pages (/terms, /sms-terms, /privacy) | Done 2026-12-19 (PR #6 to #8) |
| Default admin password replaced (TT-036) | Done 2026-12-24 |
| End-to-end test booking with texts | Passed 2026-12-24 |
| Reminder, confirm and cancel texts tested live | Passed 2026-12-27 |
| Shop-named web address (TT-041) | On hold; launched on the Cloud Run address |

## Post-MVP follow-ups
Tracked as tickets in `TrimTime-Tracker.xlsx` and in the Claude Doc "TrimTime post-MVP backlog".

- **TT-041 Shop-named web address:** on hold. Comes before email, so mail goes out from the shop's domain.
- **TT-042 Email and self-service password reset:** Brevo on the shop domain (free plan, 300 emails a day). Until then the admin resets barber passwords by hand. The app sends through Resend today, so Brevo needs a code change.
- **TT-019 Staff sign-in hardening:** three options, in order: lock sign-in after wrong passwords and require longer passwords; add an email code at sign-in; Google account gate. Parked by the owner 2026-12-20.
- **TT-043 Pick a service first:** customers choose the service, then see only barbers who offer it (barbers with All services always show). Bookings would record the service.
- **TT-044 Loading flash:** the booking page briefly shows "Online booking isn't open yet" before the barber list loads.
- **TT-045 Two-way calendar sync with iCloud:** only if wanted. Bigger build than today's one-way link (TT-040).
- **TT-046 Link the awaiting-approval count:** tapping "N awaiting approval" at the top of the Appointment Manager (or a barber's Your Bookings page) jumps to the bookings list and shows only bookings awaiting approval, with a way back to all. Owner request 2026-12-25.
- **Open questions Q10, Q11, Q13 to Q15:** premium window, booking window, premium fee, time-off clashes, paying online.

## Change history
| Date | Change | PR |
|---|---|---|
| 2026-11-07 | Auto-deploy from GitHub to Cloud Run | #1 |
| 2026-11-07 | Booking code + My Booking; cancel ≥2h; 1h lead time; approval mode; barber and admin roles; reassign; API access control | #2 |
| 2026-11-07 | Attendance confirmation; SMS; barber required; barber reschedule/move; auto-approve 1h before + 3h warnings | #3 |
| 2026-11-07 | Barber availability (hours, booking window, time off); open-slot booking; no double-booking; premium requests; text-your-barber reminder | #4 |
| 2026-12-14 | Release: bookings saved in Cloud SQL PostgreSQL; calendar shows only days with open times; premium on Sundays for opted-in barbers; moved confirmed bookings stay confirmed; password reset by email once email is set up; checks run on every PR | #5 |
| 2026-12-19 | Most Faded Barbershop shop settings, policy pages and texting consent; texts name Nextekhub as the sender; Nextekhub terms page with its own SMS section; policy pages served as plain HTML | #6, #7, #8 |
| 2026-12-20 | Launch steps: fixed the shop details command for values with an email address | #9 |
| 2026-12-20 | Logo and "Back to booking" on the policy pages; addresses for My Booking (/my-booking) and staff (/staff) so Back works; Staff Login link removed from customer pages, staff sign in at /staff (noindex); reset links open /staff | #10 |
| 2026-12-20 | Admin password: change it in Settings, or set or reset it from Google Cloud with a hash (ADMIN_PASSWORD_HASH). No "Forgot password?" until email is set up (post-MVP); the admin resets barber passwords; reset links no longer written to the log | #11 |
| 2026-12-24 | Booking page says online booking isn't open yet when no barbers are set up, with the shop phone | #12 |
| 2026-12-24 | Default admin password replaced by the owner from Cloud Shell (ADMIN_PASSWORD_HASH). Guide for changing and resetting admin and barber passwords: docs/ADMIN-PASSWORD.md | #13 |
| 2026-12-24 | Clear **Sign out** button on the staff pages; signing out ends the session on the server; staff data isn't cached by the browser | #15 |
| 2026-12-24 | Barbers can have several specialties: tick any of the shop's services, add others, or choose "All services" (covers services added later). Barbers saved with one specialty keep it, no data change needed | #14 |
| 2026-12-24 | Fix: the booking page went blank after choosing a barber | #16 |
| 2026-12-24 | Barber calendar link: each barber's bookings in Apple Calendar (or Google, Outlook) through a private subscription link on their staff page, with setup steps; cancelled bookings drop off; barber or admin can make a new link | #17 |
| 2026-12-24 | Text opt-in on the booking form is easier to see: its own "Get text updates (optional)" panel with a larger box, green when on. One reminder before booking without texts. Consent wording, links and the unchecked default are unchanged | #18 |
| 2026-12-24 | **MVP live.** Test booking passed end to end with texts. Records updated; post-MVP follow-ups logged (TT-019, TT-041 to TT-045) | #19 |
| 2026-12-25 | Post-MVP follow-up logged: TT-046, the awaiting-approval count links to the pending bookings | #20 |
| 2026-12-26 | Reminder text links straight to the booking (signed link, no code or phone to type) with the confirm button; without `PUBLIC_URL` it says to enter the code under My Booking. #22 fixed about 1 in 5 links not opening (TT-048) | #21, #22 |
| 2026-12-27 | Texts send reliably from the scheduled job: the job sends queued texts before it answers (Cloud Run can pause the app after), and a send cut off midway is retried once after 10 minutes, then shown as failed (TT-049) | #23 |
| 2026-12-27 | Each barber's own hours shown under the booking calendar and in Manage Barbers, with a note that they can differ from the shop's opening hours; barbers choose which days off take premium requests (Sunday by default); premium-only days marked purple on the calendar; Barber Availability warns about unsaved changes and before switching barber (TT-047) | #24 |
| 2026-12-27 | Premium times on the booking form stand apart: their own purple panel with a star, "+$fee each", and "Premium +$fee" on every premium time; regular times labeled "Standard times" when both show (TT-047, owner request) | #25 |
| 2026-12-27 | Customer cancels online: they get a cancellation text (opted-in numbers only) with a link to book again, and My Booking says the booking is cancelled, the barber was told, and offers Book again. Staff cancels still text the customer, but not for a booking whose time has passed (owner request, TT-050) | #26 |
| 2026-12-27 | Owner's live tests passed: reminder with confirm link, confirm, cancel, customer and barber cancellation texts | — |
| 2026-12-28 | Records updated for the enhancements since launch | this PR |
