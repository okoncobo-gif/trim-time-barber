// Shop policies, SMS terms and privacy policy shown on the site.
//
// The shop policies are a starter set the admin can rewrite in Settings. The
// SMS terms and privacy policy are filled in from the shop's own settings, so
// every shop that runs this code gets pages with its own name and contact
// details. They cover what US carriers and Twilio look for when reviewing a
// business's texting registration (A2P 10DLC): what is sent, how often,
// message and data rates, STOP and HELP, and that mobile numbers and texting
// consent are never shared for marketing.
//
// Format: "# " starts a heading, "- " a bullet, anything else a paragraph.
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
- See our Privacy Policy for how we handle your information. We never share your mobile number or your consent to get texts with anyone for marketing.`;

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

export type PolicyPage = "policies" | "sms-terms" | "privacy";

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
  const fill = (t: string) => fillPlaceholders(t, { ...values, shop_contact_line: contact, sender_line: sender, operator_line: operator });
  return {
    updated: POLICIES_UPDATED,
    policies: fill(shopPolicies || DEFAULT_SHOP_POLICIES),
    sms_terms: fill(SMS_TERMS),
    privacy: fill(PRIVACY),
  };
}
