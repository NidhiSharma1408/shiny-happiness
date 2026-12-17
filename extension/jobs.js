// Fallback jobs page for people who don't use the Google Sheet: view, edit status, delete, export, print.
// Data lives in chrome.storage.local under "jobs" (written by saveJobLocally in lib.js).
import { loadJobs, saveJobs } from './lib.js';

const STATUSES = ['Applied', 'Referred', 'Interview', 'Rejected', 'Offer'];
const $ = (id) => document.getElementById(id);

let jobs = [];

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children);
  return node;
}

function visibleJobs() {
  const q = $('search').value.trim().toLowerCase();
  const status = $('filter').value;
  return jobs.filter((j) => {
    if (status && j.status !== status) return false;
    if (!q) return true;
    return [j.company, j.role, j.notes, j.platform, j.jobId].some((v) => (v || '').toLowerCase().includes(q));
  });
}

function render() {
  const list = visibleJobs();
  const tbody = $('rows');
  tbody.replaceChildren();

  for (const job of list) {
    const select = el('select', { className: 'screen-status', ariaLabel: 'Status' });
    const options = STATUSES.includes(job.status) ? STATUSES : [job.status, ...STATUSES];
    for (const s of options) select.append(el('option', { value: s, textContent: s, selected: s === job.status }));
    select.addEventListener('change', async () => {
      job.status = select.value;
      await saveJobs(jobs);
      render();
    });

    const del = el('button', { type: 'button', className: 'small danger', textContent: 'Delete' });
    del.addEventListener('click', async () => {
      if (!confirm(`Delete "${job.role}" at ${job.company}?`)) return;
      jobs = jobs.filter((j) => j !== job);
      await saveJobs(jobs);
      render();
    });

    // Only link http(s) URLs so a stored "javascript:" value can never become a clickable link.
    const safeUrl = /^https?:\/\//i.test(job.url || '');
    const roleCell = safeUrl
      ? el('a', { href: job.url, target: '_blank', rel: 'noopener noreferrer', textContent: job.role })
      : document.createTextNode(job.role || '');

    tbody.append(el('tr', {},
      el('td', { className: 'nowrap', textContent: job.date || '' }),
      el('td', { textContent: job.company || '' }),
      el('td', {}, roleCell),
      el('td', {}, select, el('span', { className: 'print-status', textContent: job.status || '' })),
      el('td', { textContent: job.platform || '' }),
      el('td', { className: 'muted', textContent: job.jobId || '' }),
      el('td', { className: 'notes', textContent: job.notes || '' }),
      el('td', { className: 'col-actions' }, del),
    ));
  }

  const empty = $('empty');
  empty.hidden = list.length > 0;
  empty.textContent = jobs.length
    ? 'No jobs match your search or filter.'
    : 'No jobs logged yet. Open a job page and click the extension, then "Save to this browser".';

  renderCounts();
}

function renderCounts() {
  const box = $('counts');
  box.replaceChildren(el('span', { className: 'count', textContent: `${jobs.length} total` }));
  for (const s of STATUSES) {
    const n = jobs.filter((j) => j.status === s).length;
    if (n) box.append(el('span', { className: 'count', textContent: `${s}: ${n}` }));
  }
}

/** Quote for CSV, and neutralise spreadsheet formulas (=, +, -, @) so opening the file in Excel is safe. */
function csvCell(value) {
  let s = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

function exportCsv() {
  const cols = [
    ['Date', 'date'], ['Platform', 'platform'], ['Job ID', 'jobId'], ['Company', 'company'],
    ['Role', 'role'], ['URL', 'url'], ['Email', 'email'], ['Status', 'status'], ['Notes', 'notes'],
  ];
  const lines = [cols.map(([h]) => csvCell(h)).join(',')];
  for (const j of visibleJobs()) lines.push(cols.map(([, k]) => csvCell(j[k])).join(','));
  const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = el('a', { href: URL.createObjectURL(blob), download: `jobs-${new Date().toISOString().slice(0, 10)}.csv` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function init() {
  const filter = $('filter');
  for (const s of STATUSES) filter.append(el('option', { value: s, textContent: s }));

  jobs = await loadJobs();
  render();

  $('search').addEventListener('input', render);
  filter.addEventListener('change', render);
  $('exportCsv').addEventListener('click', exportCsv);
  $('print').addEventListener('click', () => window.print());

  // Keep the page in sync if a job is saved from the popup while this tab is open.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.jobs) { jobs = changes.jobs.newValue || []; render(); }
  });
}

init();
