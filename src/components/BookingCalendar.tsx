// Booking calendar (TT-036, TT-038): shows one month at a time, from today to
// the end of the chosen barber's booking window. Only days with an open time
// can be picked; days off, time off, fully booked days and days beyond the
// window are greyed out.
import React, { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { AvailableDays } from '../types';
import { hoursSummary } from '../hours';

const WEEKDAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
const pad = (n: number) => String(n).padStart(2, '0');
const monthOf = (date: string) => date.slice(0, 7); // "2026-11"
const shiftMonth = (month: string, n: number) => {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
};

export function BookingCalendar({ days, value, onChange, loading, barberName, premiumFee }: {
  days: AvailableDays | null;
  value: string;
  onChange: (date: string) => void;
  loading?: boolean;
  barberName?: string;
  premiumFee?: string;
}) {
  const [shownMonth, setMonth] = useState(days ? monthOf(value || days.open_dates[0] || days.today) : '');
  useEffect(() => {
    if (days) setMonth(monthOf(value || days.open_dates[0] || days.today));
    // Only jump when a different barber's calendar arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [days?.barber_id, days?.max_date]);

  if (!days) {
    return <div className="rounded-xl border border-black/5 bg-black/[0.02] p-4 text-sm text-black/40">{loading ? 'Loading available days…' : 'Choose a barber first to see their available days.'}</div>;
  }
  if (days.open_dates.length === 0) {
    return <div className="rounded-xl border border-black/5 bg-black/[0.02] p-4 text-sm text-black/50">No open days in the next {days.max_days_ahead} days. Please choose another barber.</div>;
  }

  // The calendar first mounts before a barber is chosen, so `shownMonth` is still
  // empty on the first draw after the days arrive (the effect above sets it
  // just after). Fall back to the barber's first open month here, or the
  // empty month makes Array(NaN) throw and the whole page goes blank.
  const month = shownMonth || monthOf(value || days.open_dates[0] || days.today);
  const open = new Set(days.open_dates);
  const premiumOnly = new Set(days.premium_dates ?? []);
  const hours = hoursSummary(days.schedule);
  const [y, m] = month.split('-').map(Number);
  const firstWeekday = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const cells: (string | null)[] = [...Array(firstWeekday).fill(null)];
  for (let d = 1; d <= daysInMonth; d++) cells.push(`${month}-${pad(d)}`);
  const canPrev = month > monthOf(days.today);
  const canNext = month < monthOf(days.max_date);
  const title = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' });

  return (
    <div className="rounded-xl border border-black/5 bg-black/[0.02] p-4 space-y-3">
      <div className="flex items-center justify-between">
        <button type="button" disabled={!canPrev} onClick={() => setMonth(shiftMonth(month, -1))} aria-label="Previous month"
          className="p-2 rounded-lg hover:bg-black/5 disabled:opacity-20 disabled:hover:bg-transparent"><ChevronLeft className="w-4 h-4" /></button>
        <p className="font-semibold text-sm">{title}</p>
        <button type="button" disabled={!canNext} onClick={() => setMonth(shiftMonth(month, 1))} aria-label="Next month"
          className="p-2 rounded-lg hover:bg-black/5 disabled:opacity-20 disabled:hover:bg-transparent"><ChevronRight className="w-4 h-4" /></button>
      </div>
      <div className="grid grid-cols-7 gap-1 text-center">
        {WEEKDAYS.map(w => <div key={w} className="text-[10px] font-bold uppercase tracking-widest text-black/30 py-1">{w}</div>)}
        {cells.map((date, i) => {
          if (!date) return <div key={`blank-${i}`} />;
          const available = open.has(date);
          const premium = available && premiumOnly.has(date);
          const selected = date === value;
          return (
            <button
              type="button" key={date} disabled={!available} onClick={() => onChange(date)}
              aria-label={premium ? `${date} (premium only)` : date} aria-pressed={selected}
              title={premium ? 'Premium times only' : undefined}
              className={`py-2 rounded-lg text-sm font-medium transition-all ${
                selected ? (premium ? 'bg-violet-700 text-white' : 'bg-black text-white')
                : premium ? 'text-violet-800 bg-violet-50 hover:bg-violet-100'
                : available ? 'hover:bg-black/10'
                : 'text-black/20 line-through cursor-not-allowed'}`}
            >
              {Number(date.slice(8))}
            </button>
          );
        })}
      </div>
      {hours && (
        <p className="text-xs text-black/60">
          <span className="font-semibold">{barberName ? `${barberName}'s hours` : 'Hours'}:</span> {hours}.{' '}
          <span className="text-black/40">Each barber sets their own hours, so they can differ from the shop's opening hours.</span>
        </p>
      )}
      {premiumOnly.size > 0 && (
        <p className="text-xs text-violet-700">Purple days have premium times only{premiumFee ? ` (+$${premiumFee})` : ''}. Your barber has to accept.</p>
      )}
      <p className="text-xs text-black/40">Bookable up to {days.max_days_ahead} days ahead. Greyed-out days have no open times.</p>
    </div>
  );
}
