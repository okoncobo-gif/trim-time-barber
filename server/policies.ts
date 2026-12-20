// Terms, shop policies, SMS terms and privacy policy shown on the site.
//
// The server writes these pages out as plain HTML (renderPolicyHtml), so they
// read the same to a person and to an automated checker that doesn't run the
// app's JavaScript, such as a texting provider's review.
//
// When a separate business runs the booking site and sends the texts (the
// "operator", e.g. Nextekhub for Most Faded Barbershop), the Terms page is
// that business's own terms, with an SMS section of its own that links to the
// shop's text message terms.
//
// The shop policies are a starter set the admin can rewrite in Settings. The
// SMS terms and privacy policy are filled in from the shop's own settings, so
// every shop that runs this code gets pages with its own name and contact
// details. They cover what US carriers and Twilio look for when reviewing a
// business's texting registration (A2P 10DLC): what is sent, how often,
// message and data rates, STOP and HELP, and that mobile numbers and texting
// consent are never shared for marketing.
//
// Format: "# " starts a heading, "- " a bullet, anything else a paragraph;
// [label](/path) links to another page of the site.
// {placeholders} are replaced with the shop's settings.

export const POLICIES_UPDATED = "December 19, 2026";

export const DEFAULT_SHOP_POLICIES = `# Booking
- Book online at least {min_lead_hours} hour ahead. Your barber confirms each booking, and you can check it any time under My Booking with your booking code.

# Arriving
- Please arrive 5 minutes early. If you're more than 15 minutes late, we may need to shorten your service or move you to the next open time.

# Cancelling and changing
- You can cancel online up to {cancel_cutoff_hours} hours before your appointment, under My Booking.
- For changes closer to your appointment, please call us at {shop_phone}.
- If you miss appointments without telling us, we may ask you to call the shop to book.

# Premium times
- Early and late times outside normal hours have a premium fee of \${premium_fee}, paid at the shop. Your barber has to accept a premium request.

# Payment
- Payment is taken at the shop after your service.

# Kids
- Children under 12 should come with a parent or guardian.

# Health and safety
- If you're feeling unwell, please reschedule. We clean and disinfect our tools between every client.

# Happy with your cut?
- If something isn't right, tell us before you leave or within 3 days, and we'll fix it at no charge.`;

const SMS_TERMS = `# {shop_name} appointment texts
- {sender_line}
- When you book with {shop_name} and tick the box to get texts, we text the mobile number you give us about that booking: when we receive it, when it's confirmed, changed or cancelled, and a reminder before your appointment. We don't send marketing texts.

# How often
- The number of texts varies with each booking, usually 2 to 5 per booking.

# Cost
- Message and data rates may apply.

# Stopping texts and getting help
- Reply STOP to any text to stop getting them. We'll send one text to confirm, then no more.
- Reply HELP for help, or call us at {shop_phone}.
- You can still book and check your booking online without texts.

# Carriers
- Mobile carriers are not liable for delayed or undelivered messages.

# Your privacy
- See our [Privacy policy](/privacy) for how we handle your information. We never share your mobile number or your consent to get texts with anyone for marketing.
- See also the [Terms](/terms) for using this site.`;

const PRIVACY = `# Who we are
- {shop_contact_line}
- {operator_line}

# What we collect
- When you book: your name, mobile number, the appointment you chose and whether you agreed to get texts.
- For our staff: name, phone number and email, used to run the booking system.

# How we use it
- To book and manage your appointments, contact you about them, and, if you agreed, text you about your booking.

# Sharing
- We don't sell your personal information.
- No mobile information will be shared with third parties or affiliates for marketing or promotional purposes. Text messaging opt-in data and consent are not shared with any third parties.
- We use a few service providers only to run the booking system: Twilio sends our texts, and Google Cloud hosts the site and its data. They may use your information only to provide that service to us.

# How long we keep it
- We keep booking records while we need them to run the shop. To have your information removed, call us at {shop_phone}.

# Changes
- If we change this policy, we'll update the date below.`;

// Terms when a separate business runs the site and sends the texts.
const OPERATOR_TERMS = `{operator} builds websites and online booking sites for businesses. This site is the online booking site for {shop_name}, built and run by {operator}. These terms cover using this site and the text messages {operator} sends for the businesses it works with.

# Using this site
- You can use this site to book, check and cancel appointments with {shop_name}. Please give accurate details and book only appointments you plan to keep.
- Each appointment is between you and {shop_name}, under its [shop policies](/policies).
- {operator} works to keep this site available and accurate, but can't promise that it will always be free of interruptions or errors.

# {operator} text messages (SMS)
- {operator} sends appointment text messages on behalf of the businesses that use its booking sites. On this site, those are texts about your own bookings with {shop_name}: when a booking is received, confirmed, changed or cancelled, and a reminder before it. {operator} does not send marketing texts.
- You get texts only if you tick the box to get them on the booking form. Booking works without them.
- Message frequency varies, usually 2 to 5 messages per booking. Message and data rates may apply.
- Reply STOP to any text to stop getting them. Reply HELP for help.
- Mobile carriers are not liable for delayed or undelivered messages.
- No mobile information will be shared with third parties or affiliates for marketing or promotional purposes. Text messaging opt-in data and consent are not shared with any third parties.
- Full text message terms for {shop_name}: [Text message terms](/sms-terms).

# Privacy
- How {operator} and {shop_name} handle your information is in the [Privacy policy](/privacy).

# Changes to these terms
- {operator} may update these terms. The date below shows the latest version.

# Contact
- {operator_contact}
- About an appointment: {shop_name}, {shop_phone}.`;

// Terms when the shop runs the site itself.
const SHOP_TERMS = `These terms cover using {shop_name}'s online booking site and its appointment text messages.

# Using this site
- You can use this site to book, check and cancel appointments with {shop_name}. Please give accurate details and book only appointments you plan to keep.
- Appointments follow our [shop policies](/policies).

# Text messages (SMS)
- We text you about your bookings only if you tick the box on the booking form. Message frequency varies, usually 2 to 5 messages per booking. Message and data rates may apply. Reply STOP to stop, HELP for help.
- Full details: [Text message terms](/sms-terms).

# Privacy
- See our [Privacy policy](/privacy).

# Contact
- {shop_name}, {shop_phone}.`;

export type PolicyPage = "terms" | "policies" | "sms-terms" | "privacy";

// Unknown or empty placeholders: a missing phone reads "the shop", anything else is left out.
export function fillPlaceholders(text: string, values: Record<string, string>): string {
  return text.replace(/\{(\w+)\}/g, (_whole, key: string) => values[key] || (key === "shop_phone" ? "the shop" : ""));
}

export function policyPages(values: Record<string, string>, shopPolicies: string) {
  const contact = [values.shop_name, values.shop_address].filter(Boolean).join(", ")
    + (values.shop_phone ? `. Phone: ${values.shop_phone}.` : ".");
  // When a separate registered business sends the texts (for example a company
  // that runs the booking site for the shop), the terms say so by name.
  const legal = (values.shop_legal_name || "").trim();
  const separate = legal && legal.toLowerCase() !== (values.shop_name || "").toLowerCase();
  const sender = separate
    ? `These texts are sent by ${legal} on behalf of ${values.shop_name}. In these terms, "we" means ${legal} and ${values.shop_name}.`
    : `These texts are sent by ${values.shop_name}.`;
  const operator = separate
    ? `This booking site and its texts are run by ${legal} for ${values.shop_name}. In this policy, "we" means ${legal} and ${values.shop_name}.`
    : `This booking site and its texts are run by ${values.shop_name}.`;
  const operatorContact = separate
    ? (values.shop_legal_email ? `${legal}: ${values.shop_legal_email}.` : `${legal}, through ${values.shop_name}.`)
    : "";
  const fill = (t: string) => fillPlaceholders(t, {
    ...values, shop_contact_line: contact, sender_line: sender, operator_line: operator,
    operator: legal, operator_contact: operatorContact,
  });
  return {
    updated: POLICIES_UPDATED,
    operator: separate ? legal : "",
    terms: fill(separate ? OPERATOR_TERMS : SHOP_TERMS),
    policies: fill(shopPolicies || DEFAULT_SHOP_POLICIES),
    sms_terms: fill(SMS_TERMS),
    privacy: fill(PRIVACY),
  };
}

// ---------------------------------------------------------------- HTML pages

const escapeHtml = (t: string) =>
  t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Escaped text, with [label](/path) turned into a link to a page of this site.
const inline = (t: string) =>
  escapeHtml(t).replace(/\[([^\]]+)\]\((\/[a-z-]*)\)/g, (_m, label, path) => `<a href="${path}">${label}</a>`);

function toHtml(text: string): string {
  const out: string[] = [];
  let bullets: string[] = [];
  const flush = () => {
    if (bullets.length) out.push(`<ul>${bullets.map(b => `<li>${inline(b)}</li>`).join("")}</ul>`);
    bullets = [];
  };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) { flush(); continue; }
    if (line.startsWith("# ")) { flush(); out.push(`<h2>${inline(line.slice(2))}</h2>`); }
    else if (line.startsWith("- ")) bullets.push(line.slice(2));
    else { flush(); out.push(`<p>${inline(line)}</p>`); }
  }
  flush();
  return out.join("\n");
}

const PAGE_TITLES: Record<PolicyPage, string> = {
  terms: "Terms and Conditions", policies: "Shop policies", "sms-terms": "Text message terms", privacy: "Privacy policy",
};

// The same scissors mark as the logo in the booking app, so every page carries
// the logo at the top and it always leads back to the booking page. Plain
// SVG, no script: these pages must read the same without JavaScript.
const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="3"/><path d="M8.12 8.12 12 12"/><path d="M20 4 8.12 15.88"/><circle cx="6" cy="18" r="3"/><path d="M14.8 14.8 20 20"/></svg>`;

// A whole HTML page. `pages` comes from policyPages(); `ready` is false until the shop's name is set.
export function renderPolicyHtml(page: PolicyPage, shopName: string, pages: ReturnType<typeof policyPages>, ready: boolean): string {
  const title = page === "terms" && pages.operator ? `${pages.operator} Terms and Conditions` : PAGE_TITLES[page];
  const text = { terms: pages.terms, policies: pages.policies, "sms-terms": pages.sms_terms, privacy: pages.privacy }[page];
  const body = ready
    ? `${toHtml(text)}\n<p class="updated">Last updated: ${escapeHtml(pages.updated)}</p>`
    : `<p class="notice">This page isn't ready yet: the shop's name hasn't been set.</p>`;
  const nav = (Object.keys(PAGE_TITLES) as PolicyPage[])
    .map(p => p === page ? `<strong>${PAGE_TITLES[p]}</strong>` : `<a href="/${p}">${PAGE_TITLES[p]}</a>`).join(" · ");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · ${escapeHtml(shopName)}</title>
<style>
  body { font-family: Georgia, "Times New Roman", serif; color: #111; max-width: 720px; margin: 0 auto; padding: 32px 24px 64px; line-height: 1.6; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
  header .logo { display: inline-flex; align-items: center; gap: 10px; color: #111; text-decoration: none; font-weight: 600; font-size: 20px; }
  header .mark { width: 32px; height: 32px; border-radius: 8px; background: #111; color: #fff; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
  header .back { font-family: system-ui, sans-serif; font-size: 14px; color: #555; text-decoration: none; border: 1px solid #ddd; border-radius: 999px; padding: 6px 14px; }
  header .back:hover { color: #111; border-color: #111; }
  h1 { font-size: 40px; line-height: 1.1; margin: 32px 0 16px; }
  h2 { font-size: 22px; margin: 28px 0 8px; }
  p, li { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; color: #333; font-size: 16px; }
  ul { padding-left: 22px; }
  a { color: #111; }
  .notice { background: #fff7e0; border: 1px solid #e8c96a; padding: 12px 16px; border-radius: 10px; }
  .updated { color: #777; font-size: 14px; margin-top: 32px; }
  nav { font-family: system-ui, sans-serif; font-size: 14px; color: #555; margin-top: 40px; border-top: 1px solid #eee; padding-top: 16px; }
</style>
</head>
<body>
<header>
<a class="logo" href="/" title="${escapeHtml(shopName)} home"><span class="mark">${LOGO_SVG}</span><span>${escapeHtml(shopName)}</span></a>
<a class="back" href="/">&larr; Back to booking</a>
</header>
<main>
<h1>${escapeHtml(title)}</h1>
${body}
</main>
<nav><a href="/">Book an appointment</a> · ${nav}</nav>
</body>
</html>`;
}
