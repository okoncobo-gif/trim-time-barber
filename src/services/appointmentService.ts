import {
  Appointment, AvailableDays, Barber, CalendarLink, Policies, BarberAvailability, BarberRemovalAction, CustomerBooking, DaySlots, NewAppointment,
  SessionUser, SmsMessage,
} from '../types';

// Staff session token, kept for the browser tab only.
const TOKEN_KEY = 'trimtime_token';
let token: string | null = null;
try { token = sessionStorage.getItem(TOKEN_KEY); } catch { /* storage unavailable */ }

export function setToken(value: string | null) {
  token = value;
  try {
    if (value) sessionStorage.setItem(TOKEN_KEY, value);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch { /* storage unavailable */ }
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function api<T>(method: string, url: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(url, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error || 'Something went wrong');
  return data as T;
}

export const appointmentService = {
  // Staff sign-in
  async login(role: 'admin' | 'barber', password: string, barber_id?: number) {
    const result = await api<{ token: string; user: SessionUser }>('POST', '/api/auth/login', { role, password, barber_id });
    setToken(result.token);
    return result.user;
  },
  me: () => api<SessionUser>('GET', '/api/auth/me'),
  // Admin changes the admin password; the answer carries a new token for this session.
  async changeAdminPassword(current_password: string, new_password: string) {
    const result = await api<{ token: string; user: SessionUser }>('POST', '/api/auth/password', { current_password, new_password });
    setToken(result.token);
    return result.user;
  },
  forgotPassword: (email: string) => api<{ success: boolean; message: string }>('POST', '/api/auth/forgot', { email }),
  resetPassword: (token: string, password: string) =>
    api<{ success: boolean; role: 'admin' | 'barber'; barber_id: number | null }>('POST', '/api/auth/reset', { token, password }),
  // Forgets the token in this tab (used when the session has already ended).
  logout: () => setToken(null),
  // Sign out: ends the session on the server too, then forgets the token.
  // The tab is signed out even if the server can't be reached.
  async signOut() {
    try { if (token) await api('POST', '/api/auth/logout'); } catch { /* still sign out here */ }
    setToken(null);
  },

  // Customer
  create: (appointment: NewAppointment) => api<CustomerBooking>('POST', '/api/appointments', appointment),
  lookup: (ref: string, phone: string) => api<CustomerBooking>('POST', '/api/bookings/lookup', { ref, phone }),
  cancelBooking: (ref: string, phone: string) => api<CustomerBooking>('POST', '/api/bookings/cancel', { ref, phone }),
  confirmAttendance: (ref: string, phone: string) => api<CustomerBooking>('POST', '/api/bookings/confirm', { ref, phone }),
  // Same three, with the link from a reminder text in place of code + phone.
  lookupByLink: (link: string) => api<CustomerBooking>('POST', '/api/bookings/lookup', { link }),
  cancelByLink: (link: string) => api<CustomerBooking>('POST', '/api/bookings/cancel', { link }),
  confirmByLink: (link: string) => api<CustomerBooking>('POST', '/api/bookings/confirm', { link }),

  getAvailability: (barberId: number, date: string) =>
    api<DaySlots>('GET', `/api/availability?barber_id=${barberId}&date=${encodeURIComponent(date)}`),
  getAvailableDays: (barberId: number) => api<AvailableDays>('GET', `/api/availability/days?barber_id=${barberId}`),

  // Barber availability (barber: own; admin: anyone)
  getBarberAvailability: (id: number) => api<BarberAvailability>('GET', `/api/barbers/${id}/availability`),
  updateBarberAvailability: (id: number, updates: Partial<Pick<BarberAvailability, 'schedule' | 'max_days_ahead' | 'accepts_premium' | 'premium_days'>>) =>
    api<BarberAvailability>('PUT', `/api/barbers/${id}/availability`, updates),
  addTimeOff: (id: number, start_date: string, end_date: string, note: string) =>
    api<BarberAvailability>('POST', `/api/barbers/${id}/time-off`, { start_date, end_date, note }),
  removeTimeOff: (id: number, timeOffId: number) => api<BarberAvailability>('DELETE', `/api/barbers/${id}/time-off/${timeOffId}`),

  // Calendar link (barber: own; admin: anyone). A reset stops the old link working.
  getCalendarLink: (id: number) => api<CalendarLink>('GET', `/api/barbers/${id}/calendar`),
  resetCalendarLink: (id: number) => api<CalendarLink>('POST', `/api/barbers/${id}/calendar/reset`),

  // Staff
  getAll: () => api<Appointment[]>('GET', '/api/appointments'),
  update: (id: number, updates: Partial<Appointment>) => api<void>('PATCH', `/api/appointments/${id}`, updates),
  delete: (id: number) => api<void>('DELETE', `/api/appointments/${id}`),

  // Settings
  getSettings: () => api<Record<string, string>>('GET', '/api/settings'),
  getPolicies: () => api<Policies>('GET', '/api/policies'),
  getAdminSettings: () => api<Record<string, string>>('GET', '/api/settings/admin'),
  getMessages: () => api<SmsMessage[]>('GET', '/api/messages'),
  updateSetting: (key: string, value: string) => api<void>('POST', '/api/settings', { key, value }),

  // Barbers
  getBarbers: () => api<Barber[]>('GET', '/api/barbers'),
  createBarber: (barber: { name: string; specialties: string[]; all_services: boolean; password?: string; phone?: string; email?: string }) =>
    api<{ id: number }>('POST', '/api/barbers', barber),
  updateBarber: (id: number, updates: { name?: string; specialties?: string[]; all_services?: boolean; password?: string; phone?: string; email?: string }) =>
    api<void>('PATCH', `/api/barbers/${id}`, updates),
  deleteBarber: (id: number, action: BarberRemovalAction, reassign_to?: number) =>
    api<{ upcoming_affected: number }>('DELETE', `/api/barbers/${id}`, { action, reassign_to }),
};
