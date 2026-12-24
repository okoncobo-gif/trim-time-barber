import React, { useState } from 'react';

// The services a barber offers: "All services" (covers every service the shop
// lists, now and later), or a tick for each of the shop's services, plus any
// others typed in. Used in the Add Barber and Edit Barber forms; read the
// result with specialtiesFromForm.
export function SpecialtyPicker({ services, initial, labelClass }: {
  services: string[];
  initial?: { all_services: boolean; specialties: string[] };
  labelClass: string;
}) {
  const [all, setAll] = useState(initial?.all_services ?? false);
  const known = new Set(services.map(s => s.toLowerCase()));
  const chosen = new Set((initial?.specialties ?? []).map(s => s.toLowerCase()));
  // Specialties saved earlier that aren't on the shop's list any more stay
  // ticked, so saving the form doesn't drop them without anyone noticing.
  const extras = (initial?.specialties ?? []).filter(s => !known.has(s.toLowerCase()));
  const options = [...services, ...extras];

  const box = 'flex items-center gap-2 px-3 py-2 rounded-lg border border-black/10 bg-white text-sm cursor-pointer has-[:disabled]:opacity-50 has-[:disabled]:cursor-default';
  return (
    <fieldset className="space-y-2">
      <legend className={labelClass}>Specialties</legend>
      <label className={`${box} font-semibold`}>
        <input type="checkbox" name="all_services" checked={all} onChange={e => setAll(e.target.checked)} />
        All services
      </label>
      {options.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {options.map(s => (
            <label key={s} className={box}>
              <input type="checkbox" name="specialties" value={s} disabled={all}
                defaultChecked={all || chosen.has(s.toLowerCase())} />
              {s}
            </label>
          ))}
        </div>
      )}
      {!all && (
        <input name="specialty_other" maxLength={200}
          placeholder={options.length ? 'Other, optional (separate with commas)' : "e.g. Men's Haircut, Beard Trim"}
          className="w-full rounded-xl border border-black/5 bg-white px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-black/5" />
      )}
      <p className="text-xs text-black/40">
        {all ? 'Covers every service the shop lists, including ones you add later.' : 'Tick each service this barber offers.'}
      </p>
    </fieldset>
  );
}

export function specialtiesFromForm(formData: FormData): { all_services: boolean; specialties: string[] } {
  if (formData.get('all_services')) return { all_services: true, specialties: [] };
  const ticked = formData.getAll('specialties').map(String);
  const other = String(formData.get('specialty_other') ?? '').split(',').map(s => s.trim()).filter(Boolean);
  return { all_services: false, specialties: [...ticked, ...other] };
}
