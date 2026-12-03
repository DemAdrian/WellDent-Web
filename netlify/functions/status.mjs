// POST /api/status: the appointment status page. Checks the Turnstile CAPTCHA, then looks the
// request up by reference and phone/email with check_status() (003_status_check.sql).
//   { ref, contact, turnstile_token } -> { found: false } or { found: true, status, ..., intake_token }
//
// Environment variables: SUPABASE_URL, SUPABASE_SECRET_KEY, TURNSTILE_SECRET_KEY, IP_HASH_SALT
// (the same ones book.mjs uses).

import { createHash } from 'node:crypto';

const GENERIC_ERROR = 'Something went wrong. Please try again, or contact the clinic.';

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : null);

export default async (req, context) => {
  if (req.method !== 'POST') return json(405, { error: 'Method not allowed.' });

  const { SUPABASE_URL, SUPABASE_SECRET_KEY, TURNSTILE_SECRET_KEY, IP_HASH_SALT } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY || !TURNSTILE_SECRET_KEY || !IP_HASH_SALT) {
    console.error('status: missing environment variables');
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
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
    const captcha = await res.json();
    if (!captcha.success) return json(400, { error: 'Please complete the verification and try again.' });
  } catch (err) {
    console.error('status: turnstile request failed', err);
    return json(502, { error: GENERIC_ERROR });
  }

  // 2. Look it up (the database checks the reference and contact format)
  const key = SUPABASE_SECRET_KEY;
  const headers = { 'content-type': 'application/json', apikey: key };
  // Legacy service_role keys are JWTs and also need the Authorization header.
  if (key.startsWith('eyJ')) headers.authorization = `Bearer ${key}`;

  let res;
  try {
    res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/check_status`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        p_ref: text(body.ref, 40),
        p_contact: text(body.contact, 300),
        p_ip_hash: ip ? createHash('sha256').update(IP_HASH_SALT + ip).digest('hex') : null,
      }),
    });
  } catch (err) {
    console.error('status: supabase request failed', err);
    return json(502, { error: GENERIC_ERROR });
  }

  if (res.ok) return json(200, await res.json());

  const err = await res.json().catch(() => ({}));
  // P0001 = a "raise exception" in check_status: a message meant for the patient.
  if (err.code === 'P0001' && err.message) return json(400, { error: err.message });

  console.error('status: check_status failed', res.status, err.code);
  return json(500, { error: GENERIC_ERROR });
};

export const config = { path: '/api/status' };
