import React, { useEffect, useState } from 'react';
import { CalendarPlus, Check, Copy, RefreshCw } from 'lucide-react';
import { Barber, CalendarLink as Link } from '../types';
import { appointmentService } from '../services/appointmentService';

const select = 'px-2 py-1.5 rounded-lg border border-black/10 bg-white text-sm';
const button = 'inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-medium transition-colors';

// TT-040: a barber's private calendar link, so their TrimTime bookings show up
// in Apple Calendar (or Google Calendar, Outlook) and stay up to date there.
// Barbers see their own; the admin can pick any barber's.
export function CalendarLink({ barbers, ownBarberId, onError }: {
  barbers: Barber[];
  ownBarberId: number | null; // null = admin
  onError: (e: unknown) => void;
}) {
  const [barberId, setBarberId] = useState<number | null>(ownBarberId ?? barbers[0]?.id ?? null);
  const [link, setLink] = useState<Link | null>(null);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (barberId === null && barbers.length) setBarberId(barbers[0].id);
  }, [barbers]);

  useEffect(() => {
    if (barberId === null) return;
    setLink(null);
    setNotice('');
    setCopied(false);
    appointmentService.getCalendarLink(barberId).then(setLink).catch(onError);
  }, [barberId]);

  if (barberId === null) return null;

  const httpsUrl = link ? `${window.location.origin}${link.path}` : '';
  // webcal:// makes iPhones and Macs offer to subscribe in the Calendar app.
  const webcalUrl = httpsUrl.replace(/^https?:/, 'webcal:');
  const who = ownBarberId ? 'your' : `${barbers.find(b => b.id === barberId)?.name ?? 'this barber'}'s`;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(httpsUrl);
      setCopied(true);
    } catch {
      window.prompt('Copy this link:', httpsUrl);
    }
  };

  const reset = async () => {
    if (!window.confirm(`Make a new link for ${who} calendar? The old link stops working, so the calendar has to be added again with the new one.`)) return;
    setBusy(true);
    try {
      setLink(await appointmentService.resetCalendarLink(barberId));
      setCopied(false);
      setNotice('New link made. The old one no longer works. Remove the old calendar from Apple Calendar and add this one.');
    } catch (e) { onError(e); } finally { setBusy(false); }
  };

  return (
    <div className="glass-card rounded-2xl p-6 space-y-5">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-2">
          <CalendarPlus className="w-5 h-5 text-black/40" />
          <h2 className="text-xl font-serif">{ownBarberId ? 'My Calendar' : 'Barber Calendars'}</h2>
        </div>
        {ownBarberId === null && (
          <select value={barberId} onChange={e => setBarberId(Number(e.target.value))} className={select}>
            {barbers.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        )}
      </div>

      <p className="text-sm text-black/60">
        Show {who} TrimTime bookings in Apple Calendar on iPhone or Mac. New bookings and changes appear there by themselves,
        and cancelled bookings drop off. It also works with Google Calendar and Outlook.
      </p>

      {link && (
        <>
          <div className="flex flex-wrap gap-2">
            <a href={webcalUrl} className={`${button} bg-black text-white hover:bg-black/80`}>
              <CalendarPlus className="w-4 h-4" /> Add to Apple Calendar
            </a>
            <button onClick={copy} className={`${button} bg-black/5 hover:bg-black/10`}>
              {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />} {copied ? 'Copied' : 'Copy link'}
            </button>
          </div>
          <p className="text-xs text-black/40 break-all select-all">{httpsUrl}</p>

          <div className="grid gap-4 sm:grid-cols-2 text-sm">
            <div className="space-y-1">
              <p className="text-xs font-bold uppercase tracking-widest text-black/40">On iPhone</p>
              <ol className="list-decimal pl-5 space-y-1 text-black/70">
                <li>Open this page on the iPhone and tap <b>Add to Apple Calendar</b>, then <b>Subscribe</b>.</li>
                <li>Or in the Calendar app, tap <b>Calendars</b>, <b>Add Calendar</b>, <b>Add Subscription Calendar</b>, and paste the link.</li>
              </ol>
            </div>
            <div className="space-y-1">
              <p className="text-xs font-bold uppercase tracking-widest text-black/40">On Mac</p>
              <ol className="list-decimal pl-5 space-y-1 text-black/70">
                <li>Click <b>Add to Apple Calendar</b>, or in Calendar choose <b>File</b>, <b>New Calendar Subscription</b> and paste the link.</li>
                <li>Set <b>Auto-refresh</b> to <b>Every 5 minutes</b> so changes show up sooner.</li>
              </ol>
            </div>
          </div>

          <div className="rounded-xl bg-black/5 p-4 text-sm text-black/70 space-y-1">
            <p>This calendar is read-only. To approve, move or cancel a booking, do it here in TrimTime. The calendar catches up the next time Apple checks for changes, which can take a little while.</p>
            <p>Blocking time in Apple Calendar doesn't close times in TrimTime. Use time off under availability for that.</p>
            <p>Keep the link private: anyone who has it can see these bookings. If it gets out, make a new one.</p>
          </div>

          <div className="flex items-center gap-3 flex-wrap">
            <button onClick={reset} disabled={busy} className={`${button} border border-black/10 hover:bg-black/5 disabled:opacity-40`}>
              <RefreshCw className="w-4 h-4" /> Make a new link
            </button>
            {notice && <p className="text-sm text-emerald-700">{notice}</p>}
          </div>
        </>
      )}
    </div>
  );
}
