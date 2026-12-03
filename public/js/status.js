import { formatWhen, GENERIC_ERROR, NETWORK_ERROR } from './intake-api.js';

// Appointment status page. POSTs to /api/status (netlify/functions/status.mjs), which checks
// Turnstile and calls check_status() in the database.

const STATUS = {
  pending: {
    badge: ['Waiting for confirmation', 'status-badge-warn'],
    title: 'Your request is being reviewed',
    text: 'The clinic will check the schedule and email you once it’s confirmed, or suggest another time if that one is taken.',
  },
  confirmed: {
    badge: ['Confirmed', 'status-badge-ok'],
    title: 'Your appointment is confirmed',
    text: 'We look forward to seeing you. Please arrive about 10 minutes early.',
  },
  rejected: {
    badge: ['Not approved', 'status-badge-bad'],
    title: 'The clinic couldn’t approve this request',
    text: 'Please request another time, or contact the clinic.',
  },
  cancelled: {
    badge: ['Cancelled', 'status-badge-bad'],
    title: 'This appointment was cancelled',
    text: 'If you still need a visit, please request a new appointment.',
  },
};

const NOT_FOUND = 'We couldn’t find a request with that reference and mobile number or email. Please check both and try again.';

const form = document.getElementById('status-form');
const errorBox = document.getElementById('form-error');
const submitButton = document.getElementById('submit');
const $ = (id) => document.getElementById(id);

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

const dateOnly = (iso) =>
  new Intl.DateTimeFormat('en-PH', { timeZone: 'Asia/Manila', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(iso));

function showResult(r) {
  const info = STATUS[r.status] || STATUS.pending;
  const badge = $('result-badge');
  badge.textContent = info.badge[0];
  badge.className = `status-badge ${info.badge[1]}`;
  $('result-title').textContent = info.title;
  $('result-text').textContent = info.text;

  $('r-ref').textContent = r.ref;
  $('r-name').textContent = r.full_name;
  $('r-service').textContent = r.service;
  $('r-created').textContent = dateOnly(r.created_at);

  // Confirmed: show the booked time, and the requested one too if staff chose another.
  const confirmed = r.status === 'confirmed' && r.confirmed_start;
  $('r-when-label').textContent = confirmed ? 'Appointment' : 'Requested time';
  $('r-when').textContent = formatWhen(confirmed ? r.confirmed_start : r.preferred_start);
  const moved = confirmed && Date.parse(r.confirmed_start) !== Date.parse(r.preferred_start);
  $('r-requested-label').hidden = !moved;
  $('r-requested').hidden = !moved;
  if (moved) $('r-requested').textContent = formatWhen(r.preferred_start);

  $('r-reason').hidden = !r.status_reason;
  $('r-reason').textContent = r.status_reason ? `Message from the clinic: ${r.status_reason}` : '';

  // Patient information: a button to the form while it's open, or a note once it's in.
  $('intake-open').hidden = !r.intake_token;
  if (r.intake_token) $('intake-link').href = `/patient-info.html#t=${r.intake_token}`;
  $('intake-done').hidden = !(r.status === 'confirmed' && r.intake_submitted);

  $('lookup').hidden = true;
  const result = $('result');
  result.hidden = false;
  result.focus();
  window.scrollTo({ top: 0 });
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  errorBox.hidden = true;

  if (!form.checkValidity()) {
    form.reportValidity();
    return;
  }

  const data = new FormData(form);
  const token = data.get('cf-turnstile-response');
  if (!token) {
    showError('Please wait for the verification box to finish, then try again.');
    return;
  }

  submitButton.disabled = true;
  submitButton.textContent = 'Checking…';
  try {
    const res = await fetch('/api/status', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ref: data.get('ref'), contact: data.get('contact'), turnstile_token: token }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok && body.found) return showResult(body);
    showError(res.ok ? NOT_FOUND : body.error || GENERIC_ERROR);
  } catch {
    showError(NETWORK_ERROR);
  } finally {
    submitButton.disabled = false;
    submitButton.textContent = 'Check status';
    // Each Turnstile token works only once.
    window.turnstile?.reset();
  }
});

$('again').addEventListener('click', () => {
  $('result').hidden = true;
  $('lookup').hidden = false;
  form.reset();
  $('ref').focus();
});

// A reference in the address (status.html?ref=3F2A9C1B), e.g. from the booking confirmation.
const ref = new URLSearchParams(window.location.search).get('ref');
if (ref && /^[0-9A-Za-z]{8}$/.test(ref)) $('ref').value = ref.toUpperCase();

// Match the Turnstile box to the page theme (js/theme.js). This runs before Turnstile's api.js.
const turnstileBox = document.querySelector('.cf-turnstile');
if (turnstileBox && window.currentTheme) turnstileBox.dataset.theme = window.currentTheme();
