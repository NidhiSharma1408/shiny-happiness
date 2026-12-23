/**
 * Job Logger backend.
 *
 * Setup:
 *  1. Open your Google Sheet -> Extensions -> Apps Script, paste this file.
 *  2. Project Settings -> Script Properties -> add SECRET = <any long random string>.
 *  3. Deploy -> New deployment -> Web app -> Execute as: Me, Who has access: Anyone.
 *  4. Put the /exec URL and the same secret into the extension's Settings.
 */

var SHEET_NAME = "Applications";
var HEADERS = [
	"Date",
	"Platform",
	"Job ID",
	"Company",
	"Role",
	"URL",
	"Email used",
	"Status",
	"Last email",
	"Notes",
];
var JOB_ID_COLUMN = 3; // 1-based, matches HEADERS

// Selector mappings made with the extension's "Map" button, one row per host + field.
var MAPPINGS_SHEET_NAME = "Mappings";
var MAPPINGS_HEADERS = [
	"Host",
	"Field",
	"Path pattern",
	"Candidates (JSON)",
	"Sample",
	"Saved at",
];
var MAPPING_FIELDS = ["jobId", "company", "role"];

/** Web app entry point. Parses JSON body, checks secret, dedupes, appends, responds. */
function doPost(e) {
	try {
		var payload = JSON.parse(e.postData.contents);

		if (!isAuthorized_(payload)) {
			return jsonResponse_({ ok: false, error: "Unauthorized" });
		}
		if (payload.action === "syncMappings") {
			return jsonResponse_(syncMappings_(payload));
		}
		if (!payload.jobId || !payload.url) {
			return jsonResponse_({
				ok: false,
				error: "jobId and url are required",
			});
		}

		var sheet = getSheet_();
		var dup = findDuplicate_(sheet, payload.platform, payload.jobId);
		if (dup) {
			return jsonResponse_({
				ok: true,
				duplicate: true,
				existingDate: dup.date,
				row: dup.row,
			});
		}

		appendJob_(sheet, payload);
		return jsonResponse_({ ok: true, duplicate: false });
	} catch (err) {
		return jsonResponse_({ ok: false, error: String(err) });
	}
}

/** True if payload.secret matches the SECRET script property. */
function isAuthorized_(payload) {
	var secret = PropertiesService.getScriptProperties().getProperty("SECRET");
	return !!secret && payload && payload.secret === secret;
}

/** Get the Applications sheet (create it if missing) and make sure row 1 holds HEADERS. */
function getSheet_() {
	var ss = SpreadsheetApp.getActiveSpreadsheet();
	var sheet = ss.getSheetByName(SHEET_NAME) || ss.insertSheet(SHEET_NAME);

	if (sheet.getLastRow() === 0) {
		sheet
			.getRange(1, 1, 1, HEADERS.length)
			.setValues([HEADERS])
			.setFontWeight("bold");
		sheet.setFrozenRows(1);
		// Keep Job IDs as text so values like "000123" or "12e4" are never reinterpreted.
		sheet
			.getRange(1, JOB_ID_COLUMN, sheet.getMaxRows(), 1)
			.setNumberFormat("@");
	}
	return sheet;
}

/** Return { row, date } of an existing row with the same Platform + Job ID, or null. */
function findDuplicate_(sheet, platform, jobId) {
	var last = sheet.getLastRow();
	if (last < 2) return null;

	var tz = sheet.getParent().getSpreadsheetTimeZone();
	var rows = sheet.getRange(2, 1, last - 1, JOB_ID_COLUMN).getValues();
	for (var i = 0; i < rows.length; i++) {
		var rowPlatform = String(rows[i][1]);
		var rowJobId = String(rows[i][2]);
		if (rowPlatform === String(platform) && rowJobId === String(jobId)) {
			var d = rows[i][0];
			var date =
				d instanceof Date
					? Utilities.formatDate(d, tz, "yyyy-MM-dd")
					: String(d);
			return { row: i + 2, date: date };
		}
	}
	return null;
}

/** Append one row in HEADERS order. */
function appendJob_(sheet, payload) {
	sheet.appendRow([
		safe_(payload.date),
		safe_(payload.platform),
		safe_(payload.jobId),
		safe_(payload.company),
		safe_(payload.role),
		safe_(payload.url),
		safe_(payload.email),
		safe_(payload.status),
		"", // Last email: filled later by the Gmail sync
		safe_(payload.notes),
	]);
}

/** Get the Mappings sheet (create it if missing). Plain-text format keeps page text from becoming formulas or dates. */
function getMappingsSheet_() {
	var ss = SpreadsheetApp.getActiveSpreadsheet();
	var sheet =
		ss.getSheetByName(MAPPINGS_SHEET_NAME) ||
		ss.insertSheet(MAPPINGS_SHEET_NAME);

	if (sheet.getLastRow() === 0) {
		sheet
			.getRange(1, 1, sheet.getMaxRows(), MAPPINGS_HEADERS.length)
			.setNumberFormat("@");
		sheet
			.getRange(1, 1, 1, MAPPINGS_HEADERS.length)
			.setValues([MAPPINGS_HEADERS])
			.setFontWeight("bold");
		sheet.setFrozenRows(1);
	}
	return sheet;
}

/**
 * Two-way merge of selector mappings. The extension sends everything it has; for each host + field
 * the entry with the newer savedAt wins. Responds with the full merged list so the extension can
 * pull whatever other devices saved.
 */
function syncMappings_(payload) {
	var incoming = Array.isArray(payload.mappings) ? payload.mappings : [];
	var lock = LockService.getScriptLock();
	lock.waitLock(20000);
	try {
		var sheet = getMappingsSheet_();
		var width = MAPPINGS_HEADERS.length;
		var last = sheet.getLastRow();

		var byKey = {}; // "host|field" -> { row, entry }
		if (last >= 2) {
			var rows = sheet.getRange(2, 1, last - 1, width).getValues();
			for (var i = 0; i < rows.length; i++) {
				var entry = mappingFromRow_(rows[i]);
				if (entry) byKey[entry.host + "|" + entry.field] = { row: i + 2, entry: entry };
			}
		}

		var toAppend = [];
		incoming.forEach(function (m) {
			var entry = cleanMapping_(m);
			if (!entry) return;
			var key = entry.host + "|" + entry.field;
			var cur = byKey[key];
			if (cur && (cur.row < 0 || cur.entry.savedAt >= entry.savedAt)) return;
			var values = mappingToRow_(entry);
			if (cur) {
				sheet.getRange(cur.row, 1, 1, width).setValues([values]);
				cur.entry = entry;
			} else {
				toAppend.push(values);
				byKey[key] = { row: -1, entry: entry };
			}
		});
		if (toAppend.length) {
			sheet
				.getRange(sheet.getLastRow() + 1, 1, toAppend.length, width)
				.setValues(toAppend);
		}

		return {
			ok: true,
			mappings: Object.keys(byKey).map(function (k) {
				return byKey[k].entry;
			}),
		};
	} finally {
		lock.releaseLock();
	}
}

/** Validate one mapping from the client; returns a clean copy or null. */
function cleanMapping_(m) {
	if (!m || typeof m !== "object") return null;
	if (MAPPING_FIELDS.indexOf(m.field) < 0) return null;
	if (!m.host || typeof m.host !== "string") return null;
	if (!Array.isArray(m.candidates) || !m.savedAt) return null;
	return {
		host: m.host,
		field: m.field,
		pathPattern: String(m.pathPattern == null ? "" : m.pathPattern),
		candidates: m.candidates.slice(0, 20).map(function (c) {
			return { type: String(c.type), selector: String(c.selector), unique: !!c.unique };
		}),
		sample: String(m.sample == null ? "" : m.sample).slice(0, 300),
		savedAt: String(m.savedAt),
	};
}

function mappingToRow_(e) {
	return [
		e.host,
		e.field,
		e.pathPattern,
		JSON.stringify(e.candidates),
		e.sample,
		e.savedAt,
	];
}

function mappingFromRow_(row) {
	var candidates;
	try {
		candidates = JSON.parse(row[3]);
	} catch (err) {
		return null;
	}
	var saved = row[5];
	return cleanMapping_({
		host: String(row[0]),
		field: String(row[1]),
		pathPattern: String(row[2]),
		candidates: candidates,
		sample: String(row[4]),
		savedAt: saved instanceof Date ? saved.toISOString() : String(saved),
	});
}

/** Wrap an object as a JSON ContentService response. */
function jsonResponse_(obj) {
	return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
		ContentService.MimeType.JSON
	);
}

/** Stringify a value and neutralize leading =,+,-,@ so page text can't become a formula. */
function safe_(value) {
	var s = value == null ? "" : String(value);
	return /^[=+\-@]/.test(s) ? "'" + s : s;
}
