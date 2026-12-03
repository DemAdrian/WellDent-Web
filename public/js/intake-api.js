// Shared by welcome.js and patient-info.js.
//
// The link from the approval email looks like /welcome.html#t=<64 hex characters>. The token is
// in the #fragment, which browsers never send to a server or in a Referer header; the pages
// send it only to /api/intake.

export const TZ = 'Asia/Manila';
export const GENERIC_ERROR = 'Something went wrong. Please try again, or contact the clinic.';
export const NETWORK_ERROR = "We couldn't reach the server. Check your internet connection and try again.";

export function readToken() {
  const token = new URLSearchParams(window.location.hash.slice(1)).get('t');
  return token && /^[0-9a-f]{64}$/.test(token) ? token : null;
}

/** Returns { ok, status, body }. status 0 means the request never reached the server. */
export async function callIntake(action, token, data) {
  try {
    const res = await fetch('/api/intake', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, token, data }),
    });
    const body = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, body };
  } catch {
    return { ok: false, status: 0, body: {} };
  }
}

export function formatWhen(iso) {
  const when = new Date(iso);
  return new Intl.DateTimeFormat('en-PH', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(when)
    + ' at ' + new Intl.DateTimeFormat('en-PH', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(when);
}

export const firstWord = (name) => String(name || '').trim().split(/\s+/)[0] || '';

/** Fills the "Reference / Date and time / Service" summary used on both pages. */
export function fillSummary(request) {
  document.querySelectorAll('[data-ref]').forEach((el) => { el.textContent = request.ref; });
  document.querySelectorAll('[data-when]').forEach((el) => { el.textContent = formatWhen(request.confirmed_start); });
  document.querySelectorAll('[data-service]').forEach((el) => { el.textContent = request.service; });
}

/** Shows one <section> of the page and hides the others listed. */
export function show(id, all) {
  for (const other of all) document.getElementById(other).hidden = other !== id;
  const section = document.getElementById(id);
  section.focus?.();
  window.scrollTo({ top: 0 });
}

/** Messages for a failed check, for the "link problem" section. */
export function problemText(result) {
  if (result.status === 0) return ['We couldn’t check your link', NETWORK_ERROR];
  if (result.status === 404) {
    return ['This link isn’t valid',
      'It may have expired, or only part of it was copied. Open the link from your confirmation email again, or contact the clinic for a new one.'];
  }
  return ['We couldn’t check your link', result.body.error || GENERIC_ERROR];
}
