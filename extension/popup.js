import {
  loadSettings, saveSettings, getActiveTab, getSelectedText,
  derivePlatform, buildPayload, postToSheet, startMapping, takeLastCapture, getMappedFields,
  usesSheet, saveJobLocally, syncMappings,
} from './lib.js';
import { detectFields } from './adapters.js';

const $ = (id) => document.getElementById(id);

const FORM_FIELDS = ['url', 'date', 'platform', 'jobId', 'company', 'role', 'email', 'notes'];

/** Entry point: load settings, prefill the form, wire up buttons. */
async function init() {
  chrome.runtime.sendMessage({ type: 'popup-opened' }).catch(() => {});
  const settings = await loadSettings();
  renderSettings(settings);
  $('saveSettings').addEventListener('click', onSaveSettings);
  $('save').addEventListener('click', onSave);
  $('syncMappings').addEventListener('click', onSyncClick);
  $('settingsToggle').addEventListener('click', () => { $('settings').hidden = !$('settings').hidden; });

  $('viewJobs').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('jobs.html') });
    window.close();
  });
  $('save').textContent = usesSheet(settings) ? 'Save to sheet' : 'Save to this browser';

  let tab;
  try {
    tab = await getActiveTab();
  } catch (err) {
    showStatus(err.message, 'error');
    return;
  }
  await prefillForm(tab, settings);
  await restoreDraft(tab);
  wireSelectionButtons(tab);
  wireMapButtons(tab);
  await applyLastCapture(tab);
  await renderMapped(tab);
  if (usesSheet(settings)) backgroundSync(tab, settings);
}

/**
 * Sync mappings with the sheet without delaying the popup. If another device's mappings arrive,
 * re-run detection and fill any field still empty, so a fresh browser works on first open.
 */
async function backgroundSync(tab, settings) {
  try {
    const { pulled } = await syncMappings(settings);
    if (!pulled) return;
    await renderMapped(tab);
    const { values } = await detectFields(tab);
    for (const key of ['company', 'role', 'jobId']) {
      if (values[key] && !$(key).value.trim()) $(key).value = values[key];
    }
  } catch (err) {
    showStatus(`Mapping sync failed: ${err.message}`, 'warn');
  }
}

/** Manual "Sync field mappings" button in Settings. */
async function onSyncClick() {
  const settings = await loadSettings();
  if (!usesSheet(settings)) {
    showStatus('Set the web app URL and secret first, then sync.', 'warn');
    return;
  }
  showStatus('Syncing mappings…', '');
  try {
    const { total, pulled } = await syncMappings(settings);
    showStatus(`Mappings synced ✓ (${total} total, ${pulled} updated here)`, 'ok');
    const tab = await getActiveTab();
    await renderMapped(tab);
  } catch (err) {
    showStatus(err.message, 'error');
  }
}

/** Mapped fields get a "mapped" tag and their Map button becomes an outlined "Re-map". */
async function renderMapped(tab) {
  const mapped = await getMappedFields(tab.url);
  document.querySelectorAll('[data-map]').forEach((btn) => {
    const isMapped = mapped.includes(btn.dataset.map);
    btn.classList.toggle('mapped', isMapped);
    btn.querySelector('.label').textContent = isMapped ? 'Re-map' : 'Map';
  });
  document.querySelectorAll('[data-tag]').forEach((tag) => {
    tag.hidden = !mapped.includes(tag.dataset.tag);
  });
}

/** "Map" buttons: inject the mapper into the page. The popup closes itself as the page takes focus. */
function wireMapButtons(tab) {
  document.querySelectorAll('[data-map]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await saveDraft(tab);
        await startMapping(tab.id, btn.dataset.map);
        window.close();
      } catch (err) {
        showStatus(err.message, 'error');
      }
    });
  });
}

/** The popup closes while mapping, so stash the form (keyed by tab URL) before it goes. */
async function saveDraft(tab) {
  await chrome.storage.local.set({ formDraft: { url: tab.url, values: readForm(), at: Date.now() } });
}

/** Put back unsaved edits for this page. Non-empty draft values win over auto-detected ones. */
async function restoreDraft(tab) {
  const { formDraft } = await chrome.storage.local.get('formDraft');
  if (!formDraft || formDraft.url !== tab.url || Date.now() - formDraft.at > 30 * 60 * 1000) return;
  for (const id of FORM_FIELDS) {
    if (formDraft.values[id]) $(id).value = formDraft.values[id];
  }
  if (formDraft.values.status) $('status-select').value = formDraft.values.status;
  $('platformChip').textContent = $('platform').value;
  $('platformChip').hidden = !$('platform').value;
}

/** After mapping, the clicked element's text is the field value too, so fill it on reopen. */
async function applyLastCapture(tab) {
  const cap = await takeLastCapture(tab.url);
  if (!cap) return;
  if (FORM_FIELDS.includes(cap.field)) $(cap.field).value = cap.text;
  showStatus(`Mapped ${cap.field} ✓ (selector saved for ${cap.host})`, 'ok');
}

/** Fill URL, date (today), platform, email/status defaults, plus anything detectFields finds. */
async function prefillForm(tab, settings) {
  const now = new Date();
  const today = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);

  $('url').value = tab.url;
  $('date').value = today;
  $('platform').value = derivePlatform(tab.url);
  $('platformChip').textContent = $('platform').value;
  $('platformChip').hidden = !$('platform').value;
  $('email').value = settings.defaultEmail;
  $('status-select').value = settings.defaultStatus;

  const { values, failed } = await detectFields(tab);
  for (const key of ['company', 'role', 'jobId']) {
    if (values[key]) $(key).value = values[key];
  }
  if (failed.length) {
    showStatus(`Saved selector no longer matches for: ${failed.join(', ')}. Click Map to redo it.`, 'warn');
  }
}

/** Hook every "Use selection" button: grab highlighted text and put it into its target field. */
function wireSelectionButtons(tab) {
  document.querySelectorAll('[data-fill]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const text = await getSelectedText(tab.id);
      if (!text) {
        showStatus('Highlight some text on the page first, then click again.', 'warn');
        return;
      }
      $(btn.dataset.fill).value = text;
      showStatus('', '');
    });
  });
}

/** Read all form fields into a plain object. */
function readForm() {
  const values = {};
  for (const id of FORM_FIELDS) values[id] = $(id).value;
  values.status = $('status-select').value;
  return values;
}

/** Validate, build payload, post to sheet, and report the outcome. */
async function onSave() {
  const form = readForm();
  if (!form.url.trim() || !form.company.trim() || !form.role.trim()) {
    showStatus('URL, company and role are required.', 'error');
    return;
  }

  const btn = $('save');
  btn.disabled = true;
  showStatus('Saving…', '');
  try {
    const settings = await loadSettings();
    const payload = buildPayload(form, settings);
    const sheet = usesSheet(settings);
    const result = sheet ? await postToSheet(payload, settings) : await saveJobLocally(payload);
    if (!result.ok) {
      showStatus(result.error || 'The sheet rejected the request.', 'error');
    } else if (result.duplicate) {
      showStatus(`Already logged on ${result.existingDate}. Nothing added.`, 'warn');
    } else {
      await chrome.storage.local.remove('formDraft');
      showStatus(sheet ? 'Added to your sheet ✓' : 'Saved in this browser ✓', 'ok');
    }
  } catch (err) {
    // Form values stay in place so the user can just click Save again.
    showStatus(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

/** Show a message under the form. type: "ok" | "warn" | "error" | "" for neutral. */
function showStatus(message, type) {
  const el = $('status');
  el.textContent = message;
  el.className = type || '';
}

/** Populate the settings section from stored settings. */
function renderSettings(settings) {
  $('webAppUrl').value = settings.webAppUrl;
  $('secret').value = settings.secret;
  $('defaultEmail').value = settings.defaultEmail;
  $('defaultStatus').value = settings.defaultStatus;
}

/** Read the settings section and persist it. */
async function onSaveSettings() {
  await saveSettings({
    webAppUrl: $('webAppUrl').value.trim(),
    secret: $('secret').value.trim(),
    defaultEmail: $('defaultEmail').value.trim(),
    defaultStatus: $('defaultStatus').value,
  });
  $('settings').hidden = true;
  $('save').textContent = $('webAppUrl').value.trim() && $('secret').value.trim()
    ? 'Save to sheet' : 'Save to this browser';
  showStatus('Settings saved.', 'ok');
}

init().catch((err) => showStatus(err.message, 'error'));
