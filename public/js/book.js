import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from './config.js';
import { createBookingCalendar } from './booking-calendar.js';

// "Request an appointment" pop-up on the landing page (index.html), in three steps:
//   1. choose a free time on the calendar (js/booking-calendar.js)
//   2. fill in the details, pass Turnstile and send
//   3. see the reference number
// The clinic rules and the taken-time check live in submit_booking(); the calendar and the
// browser checks mirror them for convenience only.

const TZ = 'Asia/Manila';
const MAX_DAYS_AHEAD = 60;

const GENERIC_ERROR = 'Something went wrong. Please try again, or message the clinic on Facebook.';
const NETWORK_ERROR = "We couldn't reach the server. Check your internet connection and try again.";

const $ = (id) => document.getElementById(id);
const dialog = $('booking-dialog');
const form = $('booking-form');
const serviceSelect = $('service');
const dateInput = $('date');
const timeInput = $('time');
const errorBox = $('form-error');
const timeError = $('time-error');
const calNote = $('cal-note');
const nextButton = $('next');
const submitButton = $('submit');
const turnstileBox = $('turnstile');

const steps = { 1: $('step-1'), 2: $('step-2'), 3: $('success') };
let step = 1;
let calendar = null;   // created on first open
let pickedLabel = '';

// ---------------------------------------------------------------------------
// Turnstile: drawn when step 2 first opens, so visitors who only read the landing page
// don't run the check (and the token isn't minutes old by the time they send).
// api.js is loaded with ?render=explicit&onload=onTurnstileLoad, after this module.
// ---------------------------------------------------------------------------

const turnstileLoaded = new Promise((resolve) => { window.onTurnstileLoad = resolve; });
let turnstileId = null;

async function renderTurnstile() {
  if (turnstileId !== null) return;
  turnstileId = 'pending';
  await turnstileLoaded;
  turnstileId = window.turnstile.render(turnstileBox, {
    sitekey: turnstileBox.dataset.sitekey,
    theme: window.currentTheme ? window.currentTheme() : 'auto',
  });
}
const resetTurnstile = () => { if (turnstileId && turnstileId !== 'pending') window.turnstile.reset(turnstileId); };
const turnstileToken = () => (turnstileId && turnstileId !== 'pending' ? window.turnstile.getResponse(turnstileId) : '');

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

function goTo(n) {
  step = n;
  for (const [k, el] of Object.entries(steps)) el.hidden = Number(k) !== n;
  for (const dot of dialog.querySelectorAll('[data-step-dot]')) {
    const d = Number(dot.dataset.stepDot);
    dot.classList.toggle('is-current', d === n);
    dot.classList.toggle('is-done', d < n);
    if (d === n) dot.setAttribute('aria-current', 'step'); else dot.removeAttribute('aria-current');
  }
  if (n === 2) {
    $('picked-label-2').textContent = pickedLabel;
    renderTurnstile();
  }
  steps[n].querySelector('.bd-body').scrollTop = 0;
  steps[n].focus();
}

function onPick(choice) {
  dateInput.value = choice ? choice.date : '';
  timeInput.value = choice ? choice.time : '';
  pickedLabel = choice ? choice.label : '';
  $('picked-empty').hidden = !!choice;
  $('picked-time').hidden = !choice;
  $('picked-label').textContent = pickedLabel;
  nextButton.disabled = !choice;
  if (choice) timeError.hidden = true;
  // The chosen time stopped being bookable (just taken, or now under 2 hours away)
  // while the patient was on the details step: send them back to choose again.
  if (!choice && step === 2) {
    showTimeError('Your chosen time is no longer available. Please choose another.');
    goTo(1);
  }
}

function showTimeError(message) {
  timeError.textContent = message;
  timeError.hidden = false;
}

nextButton.addEventListener('click', () => {
  if (!dateInput.value) return;
  goTo(2);
});
for (const button of dialog.querySelectorAll('[data-go-step]')) {
  button.addEventListener('click', () => goTo(Number(button.dataset.goStep)));
}

// ---------------------------------------------------------------------------
// Opening and closing
// ---------------------------------------------------------------------------

const manilaToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

function open() {
  if (!calendar) {
    calendar = createBookingCalendar($('calendar'), onPick);
    loadServices();
  }
  // Start a new request after a sent one.
  if (step === 3) {
    form.reset();
    calendar.clear();
    resetTurnstile();
    goTo(1);
  }
  // Fresh booked times each time the pop-up opens.
  loadBusy();
  dialog.showModal();
  steps[step].focus();
}

for (const link of document.querySelectorAll('[data-open-booking]')) {
  link.addEventListener('click', (event) => {
    event.preventDefault();
    open();
  });
}
for (const button of dialog.querySelectorAll('[data-close-booking]')) {
  button.addEventListener('click', () => dialog.close());
}
// A click on the dimmed backdrop closes it too (the dialog has no padding, so only the
// backdrop targets it). Both press and release must be there, so dragging out of a text
// field doesn't close it. What was entered is kept for next time.
let pressedOnBackdrop = false;
dialog.addEventListener('pointerdown', (event) => { pressedOnBackdrop = event.target === dialog; });
dialog.addEventListener('click', (event) => {
  if (pressedOnBackdrop && event.target === dialog) dialog.close();
});
// Links from other pages (and the old /book.html, redirected in netlify.toml) use /?book.
if (new URLSearchParams(location.search).has('book')) {
  history.replaceState(null, '', location.pathname + location.hash);
  open();
}

// ---------------------------------------------------------------------------
// Data: taken times and services
// ---------------------------------------------------------------------------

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
    showError("We couldn't load the list of services. Please close this and refresh the page, or message the clinic on Facebook.");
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
  $('success-email').textContent = payload.email.trim().toLowerCase();
  // The reference is the first 8 characters of the request id (shown the same way in WellDent).
  const ref = id.slice(0, 8).toUpperCase();
  $('success-ref').textContent = ref;
  $('status-link').href = `/status.html?ref=${ref}`;
  $('success-when').textContent =
    new Intl.DateTimeFormat('en-PH', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(when)
    + ' at ' + new Intl.DateTimeFormat('en-PH', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(when);
  $('success-service').textContent = payload.service;
  goTo(3);
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (step !== 2) return; // Enter pressed on step 1
  errorBox.hidden = true;

  if (!dateInput.value || !timeInput.value) {
    showTimeError('Please choose a free time on the calendar first.');
    goTo(1);
    return;
  }
  if (!form.checkValidity()) {
    form.reportValidity();
    return;
  }

  const token = turnstileToken();
  if (!token) {
    showError('Please wait for the verification box to finish, then send again.');
    return;
  }

  const data = new FormData(form);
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
    const message = body.error || GENERIC_ERROR;
    if (/taken/i.test(message)) {
      // Someone just took that time: show the latest booked times and choose again.
      showTimeError(message);
      goTo(1);
      loadBusy();
    } else {
      showError(message);
    }
  } catch {
    showError(NETWORK_ERROR);
  } finally {
    submitButton.disabled = false;
    submitButton.textContent = 'Send request';
    // Each Turnstile token works only once.
    resetTurnstile();
  }
});
