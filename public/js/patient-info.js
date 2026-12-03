import {
  TZ, GENERIC_ERROR, NETWORK_ERROR, readToken, callIntake, fillSummary, show, problemText,
} from './intake-api.js';

// The clinic's Patient Information Record. Keys and option values are the same as WellDent's
// includes/patient_record.php, so the local import can copy them straight across.
// submit_patient_info() (supabase/migrations/002_patient_info.sql) checks them again.

/** Questions 1 to 7: [key, question, follow-up shown on "Yes" as [key, label] or null] */
const MEDICAL_YES_NO = [
  ['good_health', 'Are you in good health?', null],
  ['under_treatment', 'Are you under medical treatment now?', ['treatment_condition', 'If so, what is the condition being treated?']],
  ['serious_illness', 'Have you ever had a serious illness or surgical operation?', ['illness_details', 'If so, what illness or surgical operation?']],
  ['hospitalized', 'Have you ever been hospitalized?', ['hospitalization_details', 'If so, when and why?']],
  ['takes_medication', 'Are you taking any prescription/non-prescription medication?', ['medications', 'If so, please specify']],
  ['uses_tobacco', 'Do you use tobacco products?', null],
  ['uses_drugs', 'Do you use alcohol, cocaine, or other dangerous drugs?', null],
];

/** Question 9, for women only. */
const WOMEN_YES_NO = [
  ['is_pregnant', 'Are you pregnant?'],
  ['is_nursing', 'Are you nursing?'],
  ['birth_control', 'Are you taking birth control pills?'],
];

const NA_OPTION = 'na';

const ALLERGY_OPTIONS = [
  ['local_anesthetic', 'Local Anesthetic'], ['penicillin', 'Penicillin, Antibiotics'], ['latex', 'Latex'],
  ['sulfa', 'Sulfa drugs'], ['aspirin', 'Aspirin'],
];

const MEDICAL_CONDITIONS = [
  ['high_bp', 'High Blood Pressure'], ['low_bp', 'Low Blood Pressure'], ['epilepsy', 'Epilepsy/ Convulsions'],
  ['hiv', 'AIDS or HIV Infection'], ['std', 'Sexually Transmitted Disease'], ['stomach', 'Stomach troubles/ Ulcers'],
  ['fainting', 'Fainting Seizure'], ['weight_loss', 'Rapid Weight Loss'], ['radiation', 'Radiation Therapy'],
  ['joint', 'Joint Replacement/ Implant'], ['heart_surgery', 'Heart Surgery'], ['heart_attack', 'Heart Attack'],
  ['thyroid', 'Thyroid Problem'], ['heart_disease', 'Heart Disease'], ['heart_murmur', 'Heart Murmur'],
  ['rheumatic', 'Rheumatic Fever'], ['hay_fever', 'Hay Fever/ Allergies'], ['kidney', 'Kidney Disease'],
  ['diabetes', 'Diabetes'], ['chest_pain', 'Chest pain'], ['stroke', 'Stroke'], ['cancer', 'Cancer/ Tumors'],
  ['anemia', 'Anemia'], ['angina', 'Angina'], ['asthma', 'Asthma'], ['emphysema', 'Emphysema'],
  ['bleeding', 'Bleeding Problems'], ['blood_disease', 'Blood Diseases'], ['arthritis', 'Arthritis'],
  ['head_injury', 'Head injuries'], ['respiratory', 'Respiratory Problems'], ['hepatitis', 'Hepatitis/ Jaundice'],
  ['tuberculosis', 'Tuberculosis'], ['swollen_ankles', 'Swollen Ankles'],
];

const BLOOD_TYPES = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-', 'Unknown'];

/** Every text, date and select field sent as a string. */
const TEXT_FIELDS = [
  'last_name', 'first_name', 'middle_name', 'birth_date', 'sex', 'nickname', 'religion', 'nationality',
  'phone', 'email', 'occupation', 'address', 'guardian_name', 'guardian_occupation', 'referred_by',
  'consultation_reason', 'previous_dentist', 'last_dental_visit', 'dental_history',
  'physician_name', 'physician_specialty', 'physician_address', 'physician_phone',
  'treatment_condition', 'illness_details', 'hospitalization_details', 'medications',
  'allergies', 'blood_type', 'blood_pressure', 'conditions',
];

const SECTIONS = ['checking', 'problem', 'intake', 'complete'];

const form = document.getElementById('intake-form');
const errorBox = document.getElementById('form-error');
const submitButton = document.getElementById('submit');
const women = document.getElementById('women');
let token = null;
let dirty = false;
let sent = false;

// ---------------------------------------------------------------------------
// Building the questions
// ---------------------------------------------------------------------------

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== false && value != null) node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children);
  return node;
}

/** A Yes / No question, with an optional follow-up field shown on "Yes". */
function yesNo(name, text, number, follow) {
  const labelId = `q-${name}`;
  const seg = el('div', { class: 'seg', role: 'radiogroup', 'aria-labelledby': labelId });
  for (const [value, label] of [['1', 'Yes'], ['0', 'No']]) {
    seg.append(el('label', {}, el('input', { type: 'radio', name, value, required: value === '1' }), el('span', {}, label)));
  }
  const li = el('li', { class: 'q' },
    el('div', { class: 'q-row' },
      el('span', { class: 'q-text', id: labelId }, ...(number ? [el('span', { class: 'q-num' }, `${number}.`), ' '] : []), text),
      seg));

  if (follow) {
    const [key, label] = follow;
    const input = el('input', { id: key, name: key, maxlength: key === 'medications' ? 2000 : 255, disabled: true });
    const field = el('div', { class: 'field follow', hidden: true }, el('label', { for: key }, label), input);
    li.append(field);
    seg.addEventListener('change', () => {
      const yes = form.elements[name].value === '1';
      field.hidden = !yes;
      input.disabled = !yes;
    });
  }
  return li;
}

/** Checkbox tiles with an "N/A" tile that clears the others (and is cleared by them). */
function checkGrid(container, name, options) {
  for (const [value, label] of [...options, [NA_OPTION, 'N/A']]) {
    container.append(el('label', { class: value === NA_OPTION ? 'check-tile check-na' : 'check-tile' },
      el('input', { type: 'checkbox', name, value }), el('span', {}, label)));
  }
  container.addEventListener('change', (event) => {
    const box = event.target;
    if (!box.checked) return;
    for (const other of container.querySelectorAll('input')) {
      if (other !== box && (box.value === NA_OPTION || other.value === NA_OPTION)) other.checked = false;
    }
  });
}

function buildQuestions() {
  const list = document.getElementById('questions');
  MEDICAL_YES_NO.forEach(([name, text, follow], i) => list.append(yesNo(name, text, i + 1, follow)));

  const womenList = document.getElementById('women-questions');
  for (const [name, text] of WOMEN_YES_NO) womenList.append(yesNo(name, text, null, null));

  checkGrid(document.getElementById('allergy-grid'), 'allergy_list', ALLERGY_OPTIONS);
  checkGrid(document.getElementById('condition-grid'), 'medical_conditions', MEDICAL_CONDITIONS);

  const blood = document.getElementById('blood_type');
  for (const type of BLOOD_TYPES) blood.add(new Option(type, type));
}

// ---------------------------------------------------------------------------
// Dates, age and the parts of the form that depend on answers
// ---------------------------------------------------------------------------

const manilaToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

function ageFrom(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const [y, m, d] = iso.split('-').map(Number);
  const [ty, tm, td] = manilaToday().split('-').map(Number);
  const age = ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
  return age >= 0 && age < 130 ? age : null;
}

function updateDependents() {
  const age = ageFrom(form.elements.birth_date.value);
  document.getElementById('age').value = age === null ? '' : String(age);

  const minor = age !== null && age < 18;
  form.elements.guardian_name.required = minor;
  document.getElementById('guardian-required').hidden = !minor;

  const female = form.elements.sex.value === 'female';
  women.hidden = !female;
  women.disabled = !female; // disabled fields are skipped by validation and not sent
}

const answered = (name) => !!form.querySelector(`input[name="${name}"]:checked`);
const filled = (name) => form.elements[name].value.trim() !== '';

function groupOk(name, otherField) {
  return answered(name) || filled(otherField);
}

function updateChecklist() {
  const age = ageFrom(form.elements.birth_date.value);
  const patient = ['last_name', 'first_name', 'birth_date', 'sex', 'phone', 'email', 'address'].every(filled)
    && (age === null || age >= 18 || filled('guardian_name'));
  const female = form.elements.sex.value === 'female';
  const medical = MEDICAL_YES_NO.every(([name]) => answered(name))
    && (!female || WOMEN_YES_NO.every(([name]) => answered(name)))
    && groupOk('allergy_list', 'allergies')
    && groupOk('medical_conditions', 'conditions');

  const set = (key, done) => form.querySelector(`[data-check="${key}"]`).classList.toggle('done', done);
  set('patient', patient);
  set('medical', medical);
  set('consent', form.elements.consent.checked);
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

function showError(message, focus) {
  errorBox.textContent = message;
  errorBox.hidden = false;
  if (focus) focus.focus();
  else errorBox.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

function collect() {
  const fd = new FormData(form);
  const data = {};
  for (const name of TEXT_FIELDS) if (fd.has(name)) data[name] = String(fd.get(name)).trim();
  for (const [name] of [...MEDICAL_YES_NO, ...WOMEN_YES_NO]) if (fd.has(name)) data[name] = fd.get(name) === '1';
  data.allergy_list = fd.getAll('allergy_list');
  data.medical_conditions = fd.getAll('medical_conditions');
  data.consent = fd.get('consent') === 'yes';
  return data;
}

async function onSubmit(event) {
  event.preventDefault();
  errorBox.hidden = true;

  if (!form.checkValidity()) {
    form.reportValidity();
    return;
  }
  if (!groupOk('allergy_list', 'allergies')) {
    return showError('Question 8: tick any allergies, or N/A if you have none.', form.querySelector('input[name="allergy_list"]'));
  }
  if (!groupOk('medical_conditions', 'conditions')) {
    return showError('Question 12: tick any that apply, or N/A if none.', form.querySelector('input[name="medical_conditions"]'));
  }

  submitButton.disabled = true;
  submitButton.textContent = 'Sending…';
  const result = await callIntake('submit', token, collect());
  submitButton.disabled = false;
  submitButton.textContent = 'Send to the clinic';

  if (result.ok) {
    sent = true;
    return show('complete', SECTIONS);
  }
  if (result.status === 404) {
    const [title, text] = problemText(result);
    document.getElementById('problem-title').textContent = title;
    document.getElementById('problem-text').textContent = text;
    return show('problem', SECTIONS);
  }
  showError(result.status === 0 ? NETWORK_ERROR : result.body.error || GENERIC_ERROR);
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function start() {
  token = readToken();
  const result = token ? await callIntake('check', token) : { status: 404, body: {} };

  if (!result.ok || !result.body.request) {
    const [title, text] = problemText(result);
    document.getElementById('problem-title').textContent = title;
    document.getElementById('problem-text').textContent = text;
    return show('problem', SECTIONS);
  }

  const request = result.body.request;
  fillSummary(request);
  if (request.submitted) return show('complete', SECTIONS);

  buildQuestions();
  // Start from what the patient gave when booking.
  form.elements.phone.value = request.phone || '';
  form.elements.email.value = request.email || '';

  const today = manilaToday();
  form.elements.birth_date.max = today;
  document.getElementById('consent-date').textContent =
    new Intl.DateTimeFormat('en-PH', { timeZone: TZ, day: 'numeric', month: 'long', year: 'numeric' }).format(new Date());

  form.addEventListener('input', () => { dirty = true; updateDependents(); updateChecklist(); });
  form.addEventListener('change', () => { dirty = true; updateDependents(); updateChecklist(); });
  form.addEventListener('submit', onSubmit);
  window.addEventListener('beforeunload', (event) => {
    if (dirty && !sent) event.preventDefault();
  });

  updateDependents();
  updateChecklist();
  show('intake', SECTIONS);
}

start();
