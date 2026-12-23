// Helpers used by popup.js. Only the chrome.* wrappers touch browser APIs;
// everything else is pure so it can be tested in Node.

const DEFAULT_SETTINGS = {
  webAppUrl: '',
  secret: '',
  defaultEmail: '',
  defaultStatus: 'Applied',
};

// Query params that are pure tracking noise. Anything else is kept because some sites
// (e.g. LinkedIn's currentJobId) carry the job identity in the query string.
const TRACKING_PARAM = /^(utm_.*|fbclid|gclid|refid|trackingid|trk.*|lipi|midtoken|midsig|ebp|originalsubdomain|src|source)$/i;

const PLATFORMS = [
  [/(^|\.)linkedin\.com$/, 'LinkedIn'],
  [/(^|\.)naukri\.com$/, 'Naukri'],
  [/(^|\.)(myworkdayjobs|myworkdaysite|workday)\.com$/, 'Workday'],
  [/(^|\.)indeed\.[a-z.]+$/, 'Indeed'],
  [/(^|\.)wellfound\.com$/, 'Wellfound'],
  [/(^|\.)instahyre\.com$/, 'Instahyre'],
  [/(^|\.)foundit\.in$/, 'Foundit'],
  [/(^|\.)internshala\.com$/, 'Internshala'],
  [/(^|\.)glassdoor\.[a-z.]+$/, 'Glassdoor'],
  [/(^|\.)greenhouse\.io$/, 'Greenhouse'],
  [/(^|\.)lever\.co$/, 'Lever'],
  [/(^|\.)ashbyhq\.com$/, 'Ashby'],
];

/** Load settings from chrome.storage.local, merged over defaults. */
export async function loadSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

/** Persist settings to chrome.storage.local. */
export async function saveSettings(settings) {
  await chrome.storage.local.set({ settings: { ...DEFAULT_SETTINGS, ...settings } });
}

/** Return the currently active tab as { id, url, title }. */
export async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw new Error('No active tab found');
  return { id: tab.id, url: tab.url || '', title: tab.title || '' };
}

/**
 * Read the user's highlighted text on the page (first non-empty across frames).
 * Returns '' if nothing is selected or the page can't be scripted (chrome://, PDF viewer, store pages).
 */
export async function getSelectedText(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => window.getSelection().toString(),
    });
    const hit = results.map((r) => r.result || '').find((t) => t.trim());
    return hit ? hit.replace(/\s+/g, ' ').trim() : '';
  } catch {
    return '';
  }
}

/**
 * Start click-to-map for `field` (jobId | company | role): the page gets a hover
 * boundary, the next click is captured by mapper.js and saved to chrome.storage.local.
 */
export async function startMapping(tabId, field) {
  await chrome.storage.local.set({ mapRequest: { field } });
  await chrome.scripting.executeScript({ target: { tabId }, files: ['mapper.js'] });
}

/** Return (and clear) the latest mapping capture for this page's host if it is under 10 min old. */
export async function takeLastCapture(url) {
  const { lastCapture } = await chrome.storage.local.get('lastCapture');
  if (!lastCapture) return null;
  await chrome.storage.local.remove('lastCapture');
  let host = '';
  try { host = new URL(url).hostname; } catch { /* keep '' */ }
  const fresh = Date.now() - lastCapture.at < 10 * 60 * 1000;
  return fresh && lastCapture.host === host ? lastCapture : null;
}

/** Which fields (role, company, jobId) already have a saved mapping for this URL's host. */
export async function getMappedFields(url) {
  let host;
  try { host = new URL(url).hostname; } catch { return []; }
  const { mappings = {} } = await chrome.storage.local.get('mappings');
  return Object.keys(mappings[host] || {});
}

/** { host: { field: entry } } -> [{ host, field, ...entry }], the shape the sheet stores. */
export function flattenMappings(mappings) {
  const list = [];
  for (const [host, fields] of Object.entries(mappings || {})) {
    for (const [field, entry] of Object.entries(fields || {})) list.push({ host, field, ...entry });
  }
  return list;
}

export function unflattenMappings(list) {
  const mappings = {};
  for (const { host, field, ...entry } of list) {
    (mappings[host] = mappings[host] || {})[field] = entry;
  }
  return mappings;
}

/** Union of two mapping lists; for the same host + field the newer savedAt wins. */
export function mergeMappingLists(a, b) {
  const byKey = new Map();
  for (const m of [...a, ...b]) {
    const key = `${m.host}|${m.field}`;
    const cur = byKey.get(key);
    if (!cur || String(m.savedAt) > String(cur.savedAt)) byKey.set(key, m);
  }
  return [...byKey.values()];
}

/**
 * Two-way sync of selector mappings with the sheet's Mappings tab: push everything local, get back
 * the merged set (newest per host + field), and store it. Resolves to { total, pulled } where
 * `pulled` counts entries that are new or newer than what this browser had.
 */
export async function syncMappings(settings) {
  const { mappings: before = {} } = await chrome.storage.local.get('mappings');
  const res = await postToSheet(
    { secret: settings.secret, action: 'syncMappings', mappings: flattenMappings(before) },
    settings,
  );
  if (!res.ok) throw new Error(res.error || 'Mapping sync failed');
  if (!Array.isArray(res.mappings)) {
    throw new Error('Sheet did not return mappings. Deploy a new version of Code.gs first.');
  }

  // Re-read: the user may have mapped something while the request was in flight.
  const { mappings: now = {} } = await chrome.storage.local.get('mappings');
  const current = flattenMappings(now);
  const merged = mergeMappingLists(current, res.mappings);
  const seen = new Map(current.map((m) => [`${m.host}|${m.field}`, m.savedAt]));
  const pulled = merged.filter((m) => seen.get(`${m.host}|${m.field}`) !== m.savedAt).length;
  await chrome.storage.local.set({ mappings: unflattenMappings(merged) });
  return { total: merged.length, pulled };
}

/** Map a URL's hostname to a platform label, else the bare hostname. */
export function derivePlatform(url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
  for (const [pattern, label] of PLATFORMS) {
    if (pattern.test(host)) return label;
  }
  return host.replace(/^www\./, '');
}

/** Drop the fragment and tracking params, sort the rest, so one job always yields one URL. */
export function normalizeUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return (url || '').trim();
  }
  u.hash = '';
  const kept = [...u.searchParams.entries()]
    .filter(([key]) => !TRACKING_PARAM.test(key))
    .sort(([a], [b]) => a.localeCompare(b));
  u.search = '';
  for (const [k, v] of kept) u.searchParams.append(k, v);
  if (u.pathname.length > 1 && u.pathname.endsWith('/')) u.pathname = u.pathname.slice(0, -1);
  return u.toString();
}

/** FNV-1a 32-bit hash as "h-xxxxxxxx". The prefix stops Sheets reading it as a number (e.g. "12e4"). */
export function hashString(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return 'h-' + (h >>> 0).toString(16).padStart(8, '0');
}

/** Use the Job ID the user provided; only if blank, fall back to a hash of the normalized URL. */
export function resolveJobId(userJobId, url) {
  const id = (userJobId || '').trim();
  return id || hashString(normalizeUrl(url));
}

/** Turn raw form values + settings into the JSON payload the Apps Script endpoint expects. */
export function buildPayload(formValues, settings) {
  const v = formValues;
  const url = normalizeUrl(v.url);
  return {
    secret: settings.secret,
    date: (v.date || '').trim(),
    platform: (v.platform || '').trim(),
    jobId: resolveJobId(v.jobId, url),
    company: (v.company || '').trim(),
    role: (v.role || '').trim(),
    url,
    email: (v.email || '').trim(),
    status: (v.status || '').trim(),
    notes: (v.notes || '').trim(),
  };
}

/** Google Sheet sync is used only when both the web app URL and secret are set; otherwise jobs stay local. */
export function usesSheet(settings) {
  return !!(settings.webAppUrl && settings.secret);
}

/** Jobs saved in this browser (no Google Sheet setup), newest first. */
export async function loadJobs() {
  const { jobs = [] } = await chrome.storage.local.get('jobs');
  return jobs;
}

export async function saveJobs(jobs) {
  await chrome.storage.local.set({ jobs });
}

/** Local equivalent of postToSheet: same payload, same { ok, duplicate, existingDate } result. */
export async function saveJobLocally(payload) {
  const jobs = await loadJobs();
  const existing = jobs.find((j) => j.jobId === payload.jobId);
  if (existing) return { ok: true, duplicate: true, existingDate: existing.date };
  const { secret, ...job } = payload; // never store the secret with job data
  jobs.unshift({ ...job, addedAt: Date.now() });
  await saveJobs(jobs);
  return { ok: true };
}

/**
 * POST the payload to the Apps Script web app. text/plain avoids a CORS preflight.
 * Resolves to { ok, duplicate?, existingDate?, error? }.
 */
export async function postToSheet(payload, settings) {
  if (!settings.webAppUrl) throw new Error('Set the web app URL in Settings first');
  if (!settings.secret) throw new Error('Set the shared secret in Settings first');

  const res = await fetch(settings.webAppUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Web app returned HTTP ${res.status}`);

  try {
    return await res.json();
  } catch {
    throw new Error('Unexpected response. Check the deployment is set to "Anyone" and the URL ends in /exec');
  }
}
