// Shop policies, SMS terms and privacy policy pages (/policies, /sms-terms, /privacy).
// The text comes from the server, filled in with the shop's own details.
import React, { useEffect, useState } from 'react';
import { appointmentService } from '../services/appointmentService';
import { Policies } from '../types';

export type PolicyPage = 'policies' | 'sms-terms' | 'privacy';
export const POLICY_PATHS: Record<PolicyPage, string> = { policies: '/policies', 'sms-terms': '/sms-terms', privacy: '/privacy' };
const TITLES: Record<PolicyPage, string> = { policies: 'Shop policies', 'sms-terms': 'Text message terms', privacy: 'Privacy policy' };

export const pageFromPath = (path: string): PolicyPage | null =>
  (Object.keys(POLICY_PATHS) as PolicyPage[]).find(p => POLICY_PATHS[p] === path.replace(/\/$/, '')) ?? null;

// "# " heading, "- " bullet, anything else a paragraph.
export function PolicyText({ text }: { text: string }) {
  const blocks: React.ReactNode[] = [];
  let bullets: string[] = [];
  const flush = () => {
    if (bullets.length) blocks.push(<ul key={`u${blocks.length}`} className="list-disc pl-6 space-y-2 text-black/70">{bullets.map((b, i) => <li key={i}>{b}</li>)}</ul>);
    bullets = [];
  };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) { flush(); continue; }
    if (line.startsWith('# ')) { flush(); blocks.push(<h2 key={`h${blocks.length}`} className="font-serif text-2xl pt-4">{line.slice(2)}</h2>); }
    else if (line.startsWith('- ')) bullets.push(line.slice(2));
    else { flush(); blocks.push(<p key={`p${blocks.length}`} className="text-black/70">{line}</p>); }
  }
  flush();
  return <div className="space-y-4 leading-relaxed">{blocks}</div>;
}

export function PolicyPageView({ page, onNavigate }: { page: PolicyPage; onNavigate: (page: PolicyPage | null) => void }) {
  const [data, setData] = useState<Policies | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    appointmentService.getPolicies().then(setData).catch(() => setError('This page could not be loaded. Please try again.'));
  }, []);
  useEffect(() => {
    if (data) document.title = `${TITLES[page]} · ${data.shop_name}`;
    window.scrollTo(0, 0);
  }, [page, data]);

  const text = data ? { policies: data.policies, 'sms-terms': data.sms_terms, privacy: data.privacy }[page] : '';
  return (
    <div className="max-w-2xl mx-auto space-y-6">
      <button onClick={() => onNavigate(null)} className="text-sm text-black/50 hover:text-black">← Back to booking</button>
      <h1 className="font-serif text-5xl tracking-tight">{TITLES[page]}</h1>
      {error && <p className="text-red-600">{error}</p>}
      {data && !data.ready && (
        <p className="p-4 rounded-xl bg-amber-50 border border-amber-300 text-amber-900">
          This page isn't ready yet: the shop's name hasn't been set. The admin can set it in Settings → Shop details.
        </p>
      )}
      {data?.ready && (
        <>
          <PolicyText text={text} />
          <p className="text-sm text-black/40 pt-6">Last updated: {data.updated}</p>
          <div className="flex gap-4 text-sm pt-2">
            {(Object.keys(TITLES) as PolicyPage[]).filter(p => p !== page).map(p => (
              <a key={p} href={POLICY_PATHS[p]} onClick={e => { e.preventDefault(); onNavigate(p); }} className="underline text-black/60 hover:text-black">{TITLES[p]}</a>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
