// POST /api/intake: the welcome and patient-info pages, for patients whose request was approved.
//   { action: 'check',  token }        -> { request: { ref, full_name, phone, email, service, confirmed_start, submitted } }
//   { action: 'submit', token, data }  -> { ok: true }
//
// The token comes from the link WellDent emails after approving (issue_intake_link() in
// supabase/migrations/002_patient_info.sql). It is 64 random hex characters, so it can't be
// guessed, and it is good for one submission. That is why there is no CAPTCHA here.
//
// Environment variables: SUPABASE_URL and SUPABASE_SECRET_KEY (same as book.mjs).

const GENERIC_ERROR = 'Something went wrong. Please try again, or contact the clinic.';
const INVALID_LINK = 'This link is not valid or has expired.';
const TOKEN = /^[0-9a-f]{64}$/;
const MAX_BODY = 100_000; // characters; the database allows 64 KB of answers

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

async function rpc(name, args) {
  const { SUPABASE_URL, SUPABASE_SECRET_KEY: key } = process.env;
  const headers = { 'content-type': 'application/json', apikey: key };
  // Legacy service_role keys are JWTs and also need the Authorization header.
  if (key.startsWith('eyJ')) headers.authorization = `Bearer ${key}`;
  return fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, { method: 'POST', headers, body: JSON.stringify(args) });
}

export default async (req) => {
  if (req.method !== 'POST') return json(405, { error: 'Method not allowed.' });

  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) {
    console.error('intake: missing environment variables');
    return json(500, { error: GENERIC_ERROR });
  }

  const raw = await req.text();
  if (raw.length > MAX_BODY) return json(413, { error: 'The form is too long. Please shorten your answers.' });

  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return json(400, { error: 'Invalid request.' });
  }

  const token = typeof body?.token === 'string' ? body.token : '';
  if (!TOKEN.test(token)) return json(404, { error: INVALID_LINK });

  try {
    if (body.action === 'check') {
      const res = await rpc('get_intake', { p_token: token });
      if (!res.ok) {
        console.error('intake: get_intake failed', res.status, await res.text().catch(() => ''));
        return json(500, { error: GENERIC_ERROR });
      }
      const request = await res.json();
      return request ? json(200, { request }) : json(404, { error: INVALID_LINK });
    }

    if (body.action === 'submit') {
      const data = body.data;
      if (!data || typeof data !== 'object' || Array.isArray(data)) return json(400, { error: 'Invalid request.' });

      const res = await rpc('submit_patient_info', { p_token: token, p_data: data });
      if (res.ok) return json(200, { ok: true });

      const err = await res.json().catch(() => ({}));
      // P0001 = a "raise exception" in submit_patient_info: a message meant for the patient.
      if (err.code === 'P0001' && err.message) return json(400, { error: err.message });
      console.error('intake: submit_patient_info failed', res.status, err.code);
      return json(500, { error: GENERIC_ERROR });
    }
  } catch (err) {
    console.error('intake: supabase request failed', err);
    return json(502, { error: GENERIC_ERROR });
  }

  return json(400, { error: 'Invalid request.' });
};

export const config = { path: '/api/intake' };
