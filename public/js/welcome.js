import { readToken, callIntake, firstWord, fillSummary, show, problemText } from './intake-api.js';

const SECTIONS = ['checking', 'problem', 'welcome', 'complete'];

async function start() {
  const token = readToken();
  const result = token ? await callIntake('check', token) : { status: 404, body: {} };

  if (!result.ok || !result.body.request) {
    const [title, text] = problemText(result);
    document.getElementById('problem-title').textContent = title;
    document.getElementById('problem-text').textContent = text;
    return show('problem', SECTIONS);
  }

  const request = result.body.request;
  fillSummary(request);
  document.querySelectorAll('[data-first-name]').forEach((el) => { el.textContent = firstWord(request.full_name); });

  if (request.submitted) return show('complete', SECTIONS);

  // Carry the token on to the form, still in the #fragment.
  document.getElementById('fill-in').href = `/patient-info.html#t=${token}`;
  show('welcome', SECTIONS);
}

start();
