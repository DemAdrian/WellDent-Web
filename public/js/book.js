import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from './config.js';
import { createBookingCalendar } from './booking-calendar.js';

// Booking page: choose a free time on the calendar (js/booking-calendar.js), then fill in the
// details. The clinic rules and the taken-time check live in submit_booking(); the calendar
// mirrors them for convenience only.

const TZ = 'Asia/Manila';
const MAX_DAYS_AHEAD = 60;

const GENERIC_ERROR = 'Something went wrong. Please try again, or message the clinic on Facebook.';
const NETWORK_ERROR = "We couldn't reach the server. Check your internet connection and try again.";

const form = document.getElementById('booking-form');
const serviceSelect = document.getElementById('service');
const dateInput = document.getElementById('date');
const timeInput = document.getElementById('time');
const errorBox = document.getElementById('form-error');
const calNote = document.getElementById('cal-note');
const submitButton = document.getElementById('submit');

// ---------------------------------------------------------------------------
// Calendar and taken times
// ---------------------------------------------------------------------------

const manilaToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

function onPick(choice) {
  dateInput.value = choice ? choice.date : '';
  timeInput.value = choice ? choice.time : '';
  document.getElementById('picked-empty').hidden = !!choice;
  document.getElementById('picked-time').hidden = !choice;
  document.getElementById('picked-label').textContent = choice ? choice.label : '';
  if (choice) errorBox.hidden = true;
}

const calendar = createBookingCalendar(document.getElementById('calendar'), onPick);

/** Taken times (start/end only, no names) for today to 60 days ahead. */
async function loadBusy() {
  const today = manilaToday();
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/get_busy_times`, {
      method: 'POST',
      headers: { apikey: SUPABASE_PUBLISHABLE_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ p_from: today, p_to: addDays(today, MAX_DAYS_AHEAD) }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    calendar.setBusy(await res.json());
    calNote.hidden = true;
  } catch (err) {
    // Every time stays choosable; the database still refuses a taken one.
    console.error('Could not load booked times', err);
    calNote.textContent = "We couldn't load the clinic's booked times, so some times shown as free may be taken. If yours is, we'll tell you when you send.";
    calNote.hidden = false;
  }
}

document.getElementById('change-time').addEventListener('click', () => {
  document.getElementById('calendar').scrollIntoView({ behavior: 'smooth', block: 'start' });
});

// ---------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------

async function loadServices() {
  try {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/online_services?select=name&active=is.true&order=sort_order.asc,name.asc`,
      { headers: { apikey: SUPABASE_PUBLISHABLE_KEY } },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const rows = await res.json();
    if (rows.length === 0) throw new Error('no services');
    serviceSelect.replaceChildren(new Option('Choose a service', ''), ...rows.map((r) => new Option(r.name, r.name)));
    serviceSelect.disabled = false;
  } catch (err) {
    console.error('Could not load services', err);
    serviceSelect.replaceChildren(new Option('Could not load services', ''));
    showError("We couldn't load the list of services. Please refresh the page, or message the clinic on Facebook.");
  }
}

// ---------------------------------------------------------------------------
// Submit
// ---------------------------------------------------------------------------

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

function showSuccess(id, payload) {
  const when = new Date(payload.preferred_start);
  document.getElementById('success-email').textContent = payload.email.trim().toLowerCase();
  // The reference is the first 8 characters of the request id (shown the same way in WellDent).
  const ref = id.slice(0, 8).toUpperCase();
  document.getElementById('success-ref').textContent = ref;
  document.getElementById('status-link').href = `/status.html?ref=${ref}`;
  document.getElementById('success-when').textContent =
    new Intl.DateTimeFormat('en-PH', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(when)
    + ' at ' + new Intl.DateTimeFormat('en-PH', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(when);
  document.getElementById('success-service').textContent = payload.service;

  document.getElementById('booking').hidden = true;
  const success = document.getElementById('success');
  success.hidden = false;
  success.focus();
  window.scrollTo({ top: 0 });
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  errorBox.hidden = true;

  if (!dateInput.value || !timeInput.value) {
    showError('Please choose a free time on the calendar first.');
    document.getElementById('calendar').scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  if (!form.checkValidity()) {
    form.reportValidity();
    return;
  }

  const data = new FormData(form);
  const token = data.get('cf-turnstile-response');
  if (!token) {
    showError('Please wait for the verification box to finish, then send again.');
    return;
  }

  const payload = {
    full_name: data.get('full_name'),
    phone: data.get('phone'),
    email: data.get('email'),
    service: data.get('service'),
    notes: data.get('notes'),
    preferred_start: `${data.get('date')}T${data.get('time')}:00+08:00`,
    turnstile_token: token,
  };

  submitButton.disabled = true;
  submitButton.textContent = 'Sending…';
  try {
    const res = await fetch('/api/book', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok && body.id) {
      showSuccess(body.id, payload);
      return;
    }
    showError(body.error || GENERIC_ERROR);
    // Someone may have just taken that time: show the latest booked times.
    if (/taken/i.test(body.error || '')) loadBusy();
  } catch {
    showError(NETWORK_ERROR);
  } finally {
    submitButton.disabled = false;
    submitButton.textContent = 'Send request';
    // Each Turnstile token works only once.
    window.turnstile?.reset();
  }
});

// Match the Turnstile box to the page theme (js/theme.js). This runs before Turnstile's
// api.js (see the script order in book.html), so the box renders in the right theme.
const turnstileBox = document.querySelector('.cf-turnstile');
if (turnstileBox && window.currentTheme) turnstileBox.dataset.theme = window.currentTheme();

loadBusy();
loadServices();
