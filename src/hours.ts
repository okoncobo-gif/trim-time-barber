// TT-047: a barber's weekly hours in one short line, e.g.
// "Mon–Sat, 9 AM–7 PM" or "Mon 10 AM–2 PM · Tue–Sat 9 AM–7 PM".
import type { Barber, WeeklySchedule } from './types';

const SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const ORDER = [1, 2, 3, 4, 5, 6, 0]; // Monday first, like the availability editor

export const timeLabel = (t: string) => {
  const h = Number(t.slice(0, 2));
  return `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`;
};

export function hoursSummary(schedule: WeeklySchedule | undefined | null): string {
  if (!schedule) return '';
  // Group runs of consecutive working days (in Monday-first order) with the same hours.
  const groups: { days: number[]; hours: string }[] = [];
  let prev: number | null = null;
  for (const day of ORDER) {
    const h = schedule[String(day)];
    if (!h) { prev = null; continue; }
    const hours = `${timeLabel(h.start)}–${timeLabel(h.end)}`;
    const last = groups[groups.length - 1];
    if (last && prev !== null && last.hours === hours) last.days.push(day);
    else groups.push({ days: [day], hours });
    prev = day;
  }
  if (!groups.length) return 'No regular hours';
  const days = (g: number[]) => g.length === 1 ? SHORT[g[0]]
    : g.length === 2 ? `${SHORT[g[0]]}, ${SHORT[g[1]]}`
    : `${SHORT[g[0]]}–${SHORT[g[g.length - 1]]}`;
  if (groups.length === 1) return `${days(groups[0].days)}, ${groups[0].hours}`;
  return groups.map(g => `${days(g.days)} ${g.hours}`).join(' · ');
}

// Days off the barber opens for premium requests, e.g. ["Mon", "Sun"].
export const premiumOffDays = (barber: Pick<Barber, 'schedule' | 'premium_days'>) =>
  ORDER.filter(d => (barber.premium_days ?? [0]).includes(d) && !barber.schedule?.[String(d)]).map(d => SHORT[d]);
