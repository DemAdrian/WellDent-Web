// Booking calendar: a day/week time grid like WellDent's appointments calendar
// (WellDent/appointments/index.php, .cal-* styles), showing taken time as "Booked" blocks
// without names. Patients click a free half-hour to choose it.
//
// Rules mirror submit_booking() (supabase/migrations/004_busy_times.sql); the database is what
// actually enforces them, including the taken-time check.

const TZ = 'Asia/Manila';
const GRID_START = 9 * 60;   // first row: 9 AM (clinic opens)
const GRID_END = 16 * 60;    // last row ends at 4 PM (clinic closes)
const FIRST_START = 9 * 60;  // earliest start time
const LAST_START = 15 * 60;  // latest start time: 3 PM, so a 1-hour visit ends by 4 PM (WellDent's clinic.last_start)
const STEP = 30;             // start times on the hour or half hour
const VISIT = 60;            // minutes held by a website request
const MIN_LEAD = 121;        // minutes from now (the database requires 2 hours)
const MAX_DAYS_AHEAD = 60;
const HOUR_PX = 64;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ---------------------------------------------------------------------------
// Dates: ISO strings (YYYY-MM-DD) in Manila time, whatever the device's time zone
// ---------------------------------------------------------------------------

const pad = (n) => String(n).padStart(2, '0');
const hhmm = (min) => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;
const timeLabel = (min) => {
  const h = Math.floor(min / 60);
  return `${((h + 11) % 12) + 1}:${pad(min % 60)} ${h < 12 ? 'AM' : 'PM'}`;
};
const hourLabel = (h) => `${((h + 11) % 12) + 1} ${h < 12 ? 'AM' : 'PM'}`;
const utc = (iso) => new Date(`${iso}T00:00:00Z`);
const addDays = (iso, n) => {
  const d = utc(iso);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const weekday = (iso) => utc(iso).getUTCDay(); // 0 = Sunday
const mondayOf = (iso) => addDays(iso, -((weekday(iso) + 6) % 7));
const longDate = (iso) => {
  const d = utc(iso);
  return `${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][d.getUTCDay()]}, `
    + `${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][d.getUTCMonth()]} `
    + `${d.getUTCDate()}, ${d.getUTCFullYear()}`;
};

/** { date, min } of a moment, in Manila. */
function manila(when) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(when).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute) };
}

export { longDate, timeLabel };

// ---------------------------------------------------------------------------
// The calendar
// ---------------------------------------------------------------------------

/**
 * root: an empty element to draw into.
 * onPick({ date, time }) is called when a time is chosen (or null when cleared).
 * Returns { setBusy(rows), clear(), refresh() }.
 */
export function createBookingCalendar(root, onPick) {
  let busyByDay = new Map(); // date -> [[startMin, endMin], ...] merged, in grid minutes
  let picked = null;         // { date, min }
  let mode = window.matchMedia('(max-width: 720px)').matches ? 'day' : 'week';
  let now = manila(new Date());
  let view = now.date;       // any date in the week (or the day) on screen

  const lastDate = () => addDays(now.date, MAX_DAYS_AHEAD);

  function setBusy(rows) {
    const byDay = new Map();
    for (const row of rows || []) {
      const s = new Date(row.starts_at);
      const e = new Date(row.ends_at);
      if (Number.isNaN(+s) || Number.isNaN(+e) || e <= s) continue;
      // Split at Manila midnights (a booking never really spans days, but be safe).
      let day = manila(s).date;
      const endDay = manila(e).date;
      for (let guard = 0; guard < 3; guard++) {
        const from = day === manila(s).date ? manila(s).min : 0;
        const to = day === endDay ? manila(e).min : 24 * 60;
        if (to > from) {
          if (!byDay.has(day)) byDay.set(day, []);
          byDay.get(day).push([from, to]);
        }
        if (day === endDay) break;
        day = addDays(day, 1);
      }
    }
    // Merge overlaps so each taken stretch shows as one block.
    for (const [day, list] of byDay) {
      list.sort((a, b) => a[0] - b[0]);
      const merged = [];
      for (const [s, e] of list) {
        const last = merged[merged.length - 1];
        if (last && s <= last[1]) last[1] = Math.max(last[1], e);
        else merged.push([s, e]);
      }
      byDay.set(day, merged);
    }
    busyByDay = byDay;
    // A chosen time that has since been taken is dropped.
    if (picked && !bookable(picked.date, picked.min)) clear();
    render();
  }

  function taken(date, min) {
    return (busyByDay.get(date) || []).some(([s, e]) => s < min + VISIT && e > min);
  }

  /** Why a start time can't be chosen, or '' when it can. */
  function reason(date, min) {
    if (weekday(date) === 0) return 'closed';
    if (date < now.date || (date === now.date && min < now.min + MIN_LEAD)) return 'past';
    if (date > lastDate()) return 'far';
    if (min < FIRST_START || min > LAST_START || min % STEP) return 'closed';
    if (taken(date, min)) return 'taken';
    return '';
  }
  const bookable = (date, min) => reason(date, min) === '';

  function pick(date, min) {
    picked = { date, min };
    render();
    onPick({ date, time: hhmm(min), label: `${longDate(date)} at ${timeLabel(min)}` });
  }

  function clear() {
    picked = null;
    render();
    onPick(null);
  }

  function days() {
    if (mode === 'day') return [view];
    const start = mondayOf(view);
    return Array.from({ length: 7 }, (_, i) => addDays(start, i));
  }

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === false || v == null) continue;
      if (k === 'style') for (const [p, val] of Object.entries(v)) node.style.setProperty(p, val); // CSSOM, allowed by the CSP
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : v);
    }
    node.append(...children);
    return node;
  }

  function block(cls, top, height, ...children) {
    return el('div', { class: `cal-ev ${cls}${height < 52 ? ' is-short' : ''}`, style: { top: `${top}px`, height: `${height}px` } }, ...children);
  }

  function column(date) {
    const isToday = date === now.date;
    const col = el('div', { class: `cal-col${isToday ? ' is-today' : ''}${weekday(date) === 0 ? ' is-closed' : ''}` });

    for (let min = GRID_START; min < GRID_END; min += STEP) {
      const why = reason(date, min);
      const cls = `cal-slot${min % 60 ? ' is-half' : ''}`;
      if (why === '') {
        col.append(el('button', {
          type: 'button', class: cls, 'aria-label': `Choose ${longDate(date)} at ${timeLabel(min)}`,
          onclick: () => pick(date, min),
        }, el('span', {}, `+ ${timeLabel(min)}`)));
      } else {
        col.append(el('div', { class: `${cls} is-off`, title: why === 'taken' ? 'Too close to a booked time' : '' }));
      }
    }

    // Taken time, without names.
    for (const [s, e] of busyByDay.get(date) || []) {
      const from = Math.max(s, GRID_START);
      const to = Math.min(e, GRID_END);
      if (to <= from) continue;
      const top = (from - GRID_START) / 60 * HOUR_PX;
      const height = Math.max(22, (to - from) / 60 * HOUR_PX - 3);
      col.append(block('st-booked', top, height,
        el('b', {}, `${timeLabel(s)} – ${timeLabel(e)}`), el('span', { class: 'cal-ev-name' }, 'Booked')));
    }

    if (picked && picked.date === date) {
      const top = (picked.min - GRID_START) / 60 * HOUR_PX;
      const ev = block('st-selected', top, VISIT / 60 * HOUR_PX - 3,
        el('b', {}, timeLabel(picked.min)), el('span', { class: 'cal-ev-name' }, 'Your time'),
        el('span', { class: 'cal-ev-proc' }, 'Click to remove'));
      ev.setAttribute('role', 'button');
      ev.setAttribute('tabindex', '0');
      ev.setAttribute('aria-label', `Your time: ${longDate(date)} at ${timeLabel(picked.min)}. Remove`);
      ev.addEventListener('click', clear);
      ev.addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); clear(); } });
      col.append(ev);
    }

    if (isToday && now.min >= GRID_START && now.min < GRID_END) {
      col.append(el('div', { class: 'cal-now', style: { top: `${(now.min - GRID_START) / 60 * HOUR_PX}px` } }));
    }
    return col;
  }

  function render() {
    now = manila(new Date());
    const shown = days();
    const first = shown[0];
    const last = shown[shown.length - 1];

    // Toolbar: Day / Week, then ‹ date ›
    const step = mode === 'day' ? 1 : 7;
    const dateInput = el('input', {
      type: 'date', class: 'cal-date', value: view, min: now.date, max: lastDate(), 'aria-label': 'Go to date',
      onchange: (event) => { if (event.target.value) { view = event.target.value; render(); } },
    });
    const toolbar = el('div', { class: 'cal-toolbar' },
      el('div', { class: 'cal-modes', role: 'group', 'aria-label': 'View' },
        el('button', { type: 'button', class: `btn${mode === 'day' ? ' btn-primary' : ''}`, 'aria-pressed': String(mode === 'day'), onclick: () => { mode = 'day'; if (view < now.date) view = now.date; render(); } }, 'Day'),
        el('button', { type: 'button', class: `btn${mode === 'week' ? ' btn-primary' : ''}`, 'aria-pressed': String(mode === 'week'), onclick: () => { mode = 'week'; render(); } }, 'Week')),
      el('div', { class: 'cal-nav' },
        el('button', { type: 'button', class: 'btn', 'aria-label': mode === 'day' ? 'Previous day' : 'Previous week', disabled: first <= now.date, onclick: () => { view = addDays(view, -step); if (mode === 'day' && view < now.date) view = now.date; render(); } }, '‹'),
        dateInput,
        el('button', { type: 'button', class: 'btn', 'aria-label': mode === 'day' ? 'Next day' : 'Next week', disabled: last >= lastDate(), onclick: () => { view = addDays(view, step); render(); } }, '›')));

    // Head: day names and numbers (click a day in week view to open it)
    const head = el('div', { class: 'cal-head' }, el('div', { class: 'cal-corner' }));
    for (const d of shown) {
      const label = el('span', {}, WEEKDAYS[weekday(d)]);
      const num = el('b', {}, String(utc(d).getUTCDate()));
      const cls = `cal-dh${d === now.date ? ' is-today' : ''}${d < now.date ? ' is-past' : ''}`;
      head.append(mode === 'week'
        ? el('button', { type: 'button', class: cls, title: 'Open day view', onclick: () => { mode = 'day'; view = d < now.date ? now.date : d; render(); } }, label, num)
        : el('div', { class: cls }, label, num));
    }

    const times = el('div', { class: 'cal-times' });
    for (let h = GRID_START / 60; h < GRID_END / 60; h++) times.append(el('span', {}, hourLabel(h)));
    const body = el('div', { class: 'cal-body', style: { height: `${(GRID_END - GRID_START) / 60 * HOUR_PX}px` } }, times, ...shown.map(column));

    const title = mode === 'day' ? longDate(view)
      : `${MONTHS[utc(first).getUTCMonth()]} ${utc(first).getUTCDate()} – ${MONTHS[utc(last).getUTCMonth()]} ${utc(last).getUTCDate()}, ${utc(last).getUTCFullYear()}`;

    const key = el('div', { class: 'cal-key' },
      el('span', {}, el('i', { class: 'st-booked' }), 'Booked'),
      el('span', {}, el('i', { class: 'st-selected' }), 'Your time'),
      el('span', {}, el('i', { class: 'is-off' }), 'Not available'),
      el('span', { class: 'muted' }, 'Click a free half-hour to choose it. Each visit is about 1 hour.'));

    root.replaceChildren(
      toolbar,
      el('div', { class: `cal cal-${mode}`, style: { '--hour-px': `${HOUR_PX}px` } },
        el('p', { class: 'cal-title' }, title),
        el('div', { class: 'cal-scroll' }, el('div', { class: 'cal-grid' }, head, body)),
        key));
  }

  render();
  // Keep "now" and the 2-hour rule current while the page stays open.
  setInterval(() => { if (picked && !bookable(picked.date, picked.min)) clear(); else render(); }, 60_000);

  return { setBusy, clear, refresh: render };
}
