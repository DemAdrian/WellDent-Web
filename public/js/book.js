import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from './config.js';

// Clinic rules, mirrored from submit_booking() for convenience only.
// The database is what actually enforces them.
const TZ = 'Asia/Manila';
const FIRST_SLOT = 9 * 60;   // 9:00 AM, in minutes
const LAST_SLOT = 16 * 60;   // 4:00 PM
const STEP = 30;
const MIN_LEAD = 121;        // minutes from now (the database requires 2 hours)
const MAX_DAYS_AHEAD = 60;

const GENERIC_ERROR = 'Something went wrong. Please try again, or message the clinic on Facebook.';
const NETWORK_ERROR = "We couldn't reach the server. Check your internet connection and try again.";

const form = document.getElementById('booking-form');
const serviceSelect = document.getElementById('service');
const dateInput = document.getElementById('date');
const timeSelect = document.getElementById('time');
const dateHint = document.getElementById('date-hint');
const errorBox = document.getElementById('form-error');
const submitButton = document.getElementById('submit');
const DEFAULT_HINT = dateHint.textContent;

// ---------------------------------------------------------------------------
// Dates (all in Manila time, whatever the visitor's device is set to)
// ---------------------------------------------------------------------------

function manilaNow() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date()).map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const isSunday = (iso) => new Date(`${iso}T00:00:00Z`).getUTCDay() === 0;
const pad = (n) => String(n).padStart(2, '0');
const hhmm = (min) => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;
const timeLabel = (min) => {
  const h = Math.floor(min / 60);
  return `${((h + 11) % 12) + 1}:${pad(min % 60)} ${h < 12 ? 'AM' : 'PM'}`;
};

function setTimeOptions(placeholder, slots = []) {
  const previous = timeSelect.value;
  timeSelect.replaceChildren(new Option(placeholder, ''));
  for (const min of slots) timeSelect.add(new Option(timeLabel(min), hhmm(min)));
  timeSelect.disabled = slots.length === 0;
  if (slots.some((min) => hhmm(min) === previous)) timeSelect.value = previous;
}

function updateTimes() {
  const date = dateInput.value;
  const now = manilaNow();
  dateHint.textContent = DEFAULT_HINT;
  dateHint.classList.remove('warn');

  const warn = (message, placeholder) => {
    dateHint.textContent = message;
    dateHint.classList.add('warn');
    setTimeOptions(placeholder);
  };

  if (!date) return setTimeOptions('Choose a date first');
  if (date < now.date) return warn('That date has passed. Please choose another day.', 'Choose another date');
  if (date > addDays(now.date, MAX_DAYS_AHEAD)) return warn(`You can book up to ${MAX_DAYS_AHEAD} days ahead.`, 'Choose another date');
  if (isSunday(date)) return warn('The clinic is closed on Sundays. Please choose Monday to Saturday.', 'Closed on Sundays');

  const earliest = date === now.date ? Math.max(FIRST_SLOT, now.minutes + MIN_LEAD) : FIRST_SLOT;
  const slots = [];
  for (let min = FIRST_SLOT; min <= LAST_SLOT; min += STEP) if (min >= earliest) slots.push(min);

  if (slots.length === 0) return warn('No times left on this day. Please choose another date.', 'No times left');
  setTimeOptions('Choose a time', slots);
}

function initDates() {
  const today = manilaNow().date;
  dateInput.min = today;
  dateInput.max = addDays(today, MAX_DAYS_AHEAD);
  dateInput.addEventListener('change', updateTimes);
  dateInput.addEventListener('input', updateTimes);
}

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

initDates();
loadServices();
