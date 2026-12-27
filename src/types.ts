export interface Barber {
  id: number;
  name: string;
  specialty: string;       // for display: "All services" or "Men's Haircut, Beard Trim"
  specialties: string[];   // empty when all_services
  all_services: boolean;   // offers every service the shop lists, including ones added later
  has_login?: boolean;   // only returned to the admin
  phone?: string | null; // only returned to the admin
  email?: string | null; // only returned to the admin (for password reset links)
  max_days_ahead: number;
  accepts_premium: boolean;
  schedule?: WeeklySchedule; // weekly hours (TT-047)
  premium_days?: number[];   // days off open for premium requests (TT-047)
}

export type DayHours = { start: string; end: string } | null;
export type WeeklySchedule = Record<string, DayHours>; // '0' = Sunday … '6' = Saturday

export interface TimeOff {
  id: number;
  barber_id: number;
  start_date: string;
  end_date: string;
  note: string | null;
}

// A barber's private calendar link (TT-040): the path of their feed on this site.
export interface CalendarLink {
  barber_id: number;
  path: string;
}

export interface BarberAvailability {
  barber_id: number;
  schedule: WeeklySchedule;
  max_days_ahead: number;
  accepts_premium: boolean;
  premium_days: number[]; // days off open for premium requests, 0 = Sunday (TT-047)
  time_off: TimeOff[];
  clashing_bookings?: number;
}

export interface DaySlots {
  date: string;
  max_date: string;
  premium_fee: string;
  slots: { time: string; kind: 'normal' | 'premium' }[];
  message?: string;
}

// Days a customer can pick for one barber (booking calendar).
export interface AvailableDays {
  barber_id: number;
  today: string;
  max_date: string;
  max_days_ahead: number;
  open_dates: string[];
  premium_dates?: string[];   // open days with only premium times (TT-047)
  schedule?: WeeklySchedule;  // the barber's weekly hours (TT-047)
}

export type AppointmentStatus = 'pending' | 'confirmed' | 'cancelled';

export interface Appointment {
  id: number;
  ref: string;
  customer_name: string;
  customer_phone: string;
  date: string;
  time: string;
  status: AppointmentStatus;
  barber_id: number | null;
  barber_name?: string | null;
  cancelled_by?: 'customer' | 'barber' | 'admin' | null;
  approved_by?: 'barber' | 'admin' | 'auto' | 'deadline' | null;
  customer_confirmed_at?: string | null;
  premium?: number;
  premium_fee?: string | null;
  created_at: string;
  // computed by the server for the dashboard
  start_at: string;
  auto_approve_at: string;
  needs_approval_soon: boolean;
  is_past: boolean;
}

export interface SmsMessage {
  id: number;
  created_at: string;
  kind: string;
  to_role: 'customer' | 'barber' | 'admin';
  to_phone: string;
  body: string;
  status: 'queued' | 'sent' | 'not_sent' | 'failed';
  error: string | null;
}

export interface NewAppointment {
  customer_name: string;
  customer_phone: string;
  date: string;
  time: string;
  barber_id: number;
  premium_ack?: boolean;
  sms_consent?: boolean;
}

// Policy pages, filled in with the shop's details.
export interface Policies {
  shop_name: string;
  ready: boolean; // false until the shop's name is set
  updated: string;
  policies: string;
  sms_terms: string;
  privacy: string;
}

// What a customer sees about their own booking.
export interface CustomerBooking {
  ref: string;
  customer_name: string;
  date: string;
  time: string;
  status: AppointmentStatus;
  barber_name: string | null;
  can_cancel: boolean;
  cancel_cutoff_hours: number;
  customer_confirmed: boolean;
  can_confirm_attendance: boolean;
  premium: boolean;
  premium_fee: string | null;
  sms_consent: boolean;
  barber_phone: string | null;
  attendance_window_hours: number;
}

export interface SessionUser {
  role: 'admin' | 'barber';
  barber_id: number | null;
  name: string;
}

export type BarberRemovalAction = 'reassign' | 'cancel';
