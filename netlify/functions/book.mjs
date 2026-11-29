// POST /api/book: checks the Turnstile CAPTCHA, then creates a booking request
// through the submit_booking() database function.
//
// Environment variables (Netlify site settings, never committed):
//   SUPABASE_URL           https://<project>.supabase.co
//   SUPABASE_SECRET_KEY    secret (service_role) key
//   TURNSTILE_SECRET_KEY   Cloudflare Turnstile secret key
//   IP_HASH_SALT           any long random string

import { createHash } from 'node:crypto';

const GENERIC_ERROR = 'Something went wrong. Please try again, or message the clinic on Facebook.';
// Must include a timezone offset, e.g. 2026-12-01T09:00:00+08:00
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/;

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : null);

export default async (req, context) => {
  if (req.method !== 'POST') return json(405, { error: 'Method not allowed.' });

  const { SUPABASE_URL, SUPABASE_SECRET_KEY, TURNSTILE_SECRET_KEY, IP_HASH_SALT } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY || !TURNSTILE_SECRET_KEY || !IP_HASH_SALT) {
    console.error('book: missing environment variables');
    return json(500, { error: GENERIC_ERROR });
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: 'Invalid request.' });
  }

  const ip = context.ip || null;

  // 1. CAPTCHA
  const token = text(body.turnstile_token, 2048);
  if (!token) return json(400, { error: 'Please complete the verification and try again.' });

  const form = new URLSearchParams({ secret: TURNSTILE_SECRET_KEY, response: token });
  if (ip) form.set('remoteip', ip);

  let captcha;
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: form,
    });
    captcha = await res.json();
  } catch (err) {
    console.error('book: turnstile request failed', err);
    return json(502, { error: GENERIC_ERROR });
  }
  if (!captcha.success) {
    return json(400, { error: 'Please complete the verification and try again.' });
  }

  // 2. Basic shape check (the database does the real validation)
  const preferredStart = text(body.preferred_start, 40);
  if (!preferredStart || !ISO_WITH_OFFSET.test(preferredStart) || Number.isNaN(Date.parse(preferredStart))) {
    return json(400, { error: 'Please choose a date and time.' });
  }

  // 3. Create the request
  const key = SUPABASE_SECRET_KEY;
  const headers = { 'content-type': 'application/json', apikey: key };
  // Legacy service_role keys are JWTs and also need the Authorization header.
  if (key.startsWith('eyJ')) headers.authorization = `Bearer ${key}`;

  let res;
  try {
    res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/submit_booking`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        p_full_name: text(body.full_name, 200),
        p_phone: text(body.phone, 40),
        p_email: text(body.email, 300),
        p_preferred_start: preferredStart,
        p_service: text(body.service, 200),
        p_notes: text(body.notes, 2000),
        p_ip_hash: ip ? createHash('sha256').update(IP_HASH_SALT + ip).digest('hex') : null,
      }),
    });
  } catch (err) {
    console.error('book: supabase request failed', err);
    return json(502, { error: GENERIC_ERROR });
  }

  if (res.ok) return json(200, { id: await res.json() });

  const err = await res.json().catch(() => ({}));
  // P0001 = a "raise exception" in submit_booking: a message meant for the patient.
  if (err.code === 'P0001' && err.message) return json(400, { error: err.message });

  console.error('book: submit_booking failed', res.status, err);
  return json(500, { error: GENERIC_ERROR });
};

export const config = { path: '/api/book' };
