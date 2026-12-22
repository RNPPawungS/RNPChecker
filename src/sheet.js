// Google Sheet connector: imports new rows of the DATA tab of a Google Sheet into packings, like an uploaded file.
//
//   DATE       -> Operation Date   (date / date-time cell, or text dd/mm/yyyy; the time is dropped)
//   CTN NO.    -> Box No.          (cleaned like a scan: barcode.js)
//   AWB        -> Waybill No.      (cleaned like a scan: barcode.js)
//   flag_upload                    the connector writes the result here: "true" = saved, "false" = could not be imported
//   remark     (optional column)   on a "false" row the connector writes why it could not be imported
//                                  ("Import ไม่ได้: ไม่มี AWB"); text already in the cell is kept after " | ".
//                                  When the row later gets "true", a remark holding such a reason is emptied.
//                                  CTN NO. / AWB with a space (" ") is imported without it, and the remark of the row
//                                  gets "CTN NO. มีช่องว่าง (space)" / "AWB มีช่องว่าง (space)" (text already there is kept after " | ").
//
// Every SHEET_POLL_SECONDS (default 60) the server reads the tab. Only rows whose flag_upload is empty (neither true nor false)
// are checked: when there are any, they are imported as one import (history: "Import ผ่าน Google Sheet", user
// "Google Sheet Connector"), then "true" is written to flag_upload of the rows that were saved and "false" to the rows that
// could not be imported (no AWB, no date, bad date...). A "false" row is not checked again: fix it in the sheet and clear
// flag_upload to import it on the next check. A row with an error must look the same on two checks in a row before it gets
// "false", so a row still being typed is not marked half done.
// The same Waybill No. on several new rows: the lowest row wins (the rows above it get "true" too).
// Imports never overlap with uploads from the web page (lock.js).
//
// Access: a Google Cloud service account (JSON key file on the server), shared on the sheet as Editor. See README.
const crypto = require('crypto');
const fs = require('fs');
const { buildRow } = require('./parse');
const { saveImport } = require('./importcore');
const lock = require('./lock');
const barcode = require('./barcode');
const { compare } = require('./labelsheet');

const CONNECTOR_EMAIL = 'google-sheet@connector';
const CONNECTOR_NAME = 'Google Sheet Connector';
const COLS = { date: ['date', 'operationdate'], box: ['ctnno', 'boxno'], waybill: ['awb', 'waybillno'], flag: ['flagupload'] };
const HEADERS = 'DATE, CTN NO., AWB, flag_upload';
const HAS_SPACE = /\s/; // also a leading / trailing space and a no-break space
const REMARK_NAMES = ['remark', 'remarks', 'หมายเหตุ'];
/** Start of the reason the connector writes into remark: to find (and take out) its own text again. */
const MARK = 'Import ไม่ได้: ';
const SEP = ' | ';
/** remark without the connector's reason (the text someone typed there). */
const ownRemark = (v) => {
  const s = text(v);
  if (!s.startsWith(MARK)) return s;
  const i = s.indexOf(SEP);
  return i < 0 ? '' : s.slice(i + SEP.length).trim();
};
/** The reason in the sheet's own column names (the import messages use the names of the upload file). */
const sheetReason = (msg) => String(msg || '').replace(/Box No\./g, 'CTN NO.').replace(/Waybill No\./g, 'AWB').replace(/Operation Date/g, 'DATE');
/** remark for a "false" row: the reason, then what was already there. */
/** A remark that holds a reason the connector writes ("Import ไม่ได้: ..."), also when typed or pasted by hand (quotes / backticks around it). */
const isReason = (v) => /Import\s*ไม่ได้\s*:/.test(text(v));
/** The note written to remark when CTN NO. / AWB had a space (the number is imported without it), or ''. */
const spaceNote = (r) => {
  const cols = [r.boxSpace && 'CTN NO.', r.waybillSpace && 'AWB'].filter(Boolean);
  return cols.length ? `${cols.join(' และ ')} มีช่องว่าง (space)` : '';
};
const SPACE_NOTE = /^(CTN NO\.|AWB)( และ AWB)? มีช่องว่าง \(space\)$/;
/** remark for a "true" row: a reason left from an earlier "false" emptied (as before), the space note (if any) in front of the rest. */
const okRemark = (old, note) => {
  const own = isReason(old) ? '' : text(old);
  const rest = own.split(SEP).filter((p) => !SPACE_NOTE.test(p.trim())).join(SEP).trim();
  return ((note ? note + (rest ? SEP : '') : '') + rest).slice(0, 1000);
};
const withReason = (old, reason) => { const own = ownRemark(old); return (MARK + sheetReason(reason) + (own ? SEP + own : '')).slice(0, 1000); };
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z]/g, '');
const letter = (i) => { let s = ''; for (i += 1; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; };
const text = (v) => (v == null ? '' : String(v).trim());
/** flag_upload already holds a result: true / false (a checkbox or the text) */
const isDone = (v) => ['true', 'false'].includes(text(v).toLowerCase());
/** A built row (parse.js buildRow) by its content (to know that a row was not changed between two reads). */
const keyOf = (r) => crypto.createHash('sha1').update(JSON.stringify([(r.raw || '').slice(0, 64), r.box.slice(0, 64), r.waybill.slice(0, 64)])).digest('base64').slice(0, 16);

function config() {
  const e = process.env;
  return {
    id: (e.GOOGLE_SHEET_ID || '').trim(),
    tab: (e.GOOGLE_SHEET_TAB || 'DATA').trim(),
    keyFile: (e.GOOGLE_SERVICE_ACCOUNT_FILE || '').trim(),
    every: Math.max(15, Number(e.SHEET_POLL_SECONDS) || 60),
    startRow: Math.max(2, Number(e.SHEET_START_ROW) || 2),
  };
}

// ---------- Google API (service account, no extra package) ----------
let token = null;
const tokens = {}; // by scope (Sheets here, Drive for the dimension photos: drive.js)
async function accessToken(keyFile, scope = 'https://www.googleapis.com/auth/spreadsheets') {
  const t = tokens[scope];
  if (t && t.exp > Date.now() + 60000) return t.value;
  const key = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: key.client_email, scope,
    aud: key.token_uri || 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  })}`;
  const jwt = `${body}.${crypto.sign('RSA-SHA256', Buffer.from(body), key.private_key).toString('base64url')}`;
  const r = await fetch(key.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
    signal: AbortSignal.timeout(30000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Google login ไม่สำเร็จ: ${j.error_description || j.error || r.status}`);
  tokens[scope] = { value: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000, email: key.client_email };
  if (scope.endsWith('/spreadsheets')) token = tokens[scope];
  return tokens[scope].value;
}

async function api(cfg, path, opts = {}) {
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(cfg.id)}${path}`, {
    ...opts,
    headers: { Authorization: `Bearer ${await accessToken(cfg.keyFile)}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(60000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = j.error?.message || r.statusText;
    const e = new Error(r.status === 403 || r.status === 404
      ? `เข้าถึง Google Sheet ไม่ได้ (${r.status}): ${msg} (แชร์ Sheet ให้ ${token?.email || 'service account'} เป็น Editor หรือยัง?)`
      : `Google Sheet ตอบกลับผิดพลาด (${r.status}): ${msg}`);
    e.status = r.status;
    throw e;
  }
  return j;
}

const range = (cfg, a1) => `'${cfg.tab.replace(/'/g, "''")}'!${a1}`;

/** The data rows of the tab: { line, date, box, waybill, flagged }, and the flag_upload column letter. */
async function readSheet(cfg) {
  const j = await api(cfg, `/values/${encodeURIComponent(range(cfg, 'A:ZZ'))}?majorDimension=ROWS`
    + '&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER');
  const values = j.values || [];
  const head = (values[0] || []).map(norm);
  const col = {};
  for (const [k, names] of Object.entries(COLS)) col[k] = head.findIndex((h) => names.includes(h));
  if (Object.values(col).some((i) => i < 0)) {
    throw new Error(`หัวคอลัมน์ใน sheet "${cfg.tab}" ไม่ครบ ต้องมี: ${HEADERS}`);
  }
  const remark = (values[0] || []).findIndex((h) => REMARK_NAMES.includes(text(h).toLowerCase()) || REMARK_NAMES.includes(norm(h)));
  const rows = [];
  for (let i = cfg.startRow - 1; i < values.length; i++) {
    const v = values[i] || [];
    const r = { line: i + 1, date: v[col.date], box: text(v[col.box]), waybill: text(v[col.waybill]), flagged: isDone(v[col.flag]), remark: remark < 0 ? '' : text(v[remark]),
      boxSpace: HAS_SPACE.test(String(v[col.box] ?? '')), waybillSpace: HAS_SPACE.test(String(v[col.waybill] ?? '')) };
    if (text(r.date) || r.box || r.waybill) rows.push(r);
  }
  return { rows, flagCol: letter(col.flag), remarkCol: remark < 0 ? null : letter(remark) };
}

/**
 * Writes value ("true" / "false") to flag_upload of these lines (contiguous lines go in one range).
 * remarks (optional): [{ line, value }] written to remarkCol in the same request, so a row never gets its flag without its remark.
 */
async function writeFlags(cfg, flagCol, lines, value = 'true', { remarkCol = null, remarks = [] } = {}) {
  if (!lines.length) return 0;
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  const data = [];
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    data.push({ range: range(cfg, `${flagCol}${sorted[i]}:${flagCol}${sorted[j]}`), values: sorted.slice(i, j + 1).map(() => [value]) });
    i = j + 1;
  }
  if (remarkCol) for (const r of remarks) data.push({ range: range(cfg, `${remarkCol}${r.line}`), values: [[r.value]] });
  for (let i = 0; i < data.length; i += 500) {
    await api(cfg, '/values:batchUpdate', { method: 'POST', body: JSON.stringify({ valueInputOption: 'RAW', data: data.slice(i, i + 500) }) });
  }
  return sorted.length;
}

// ---------- check flags (Checker -> sheet) ----------
// After a Checker check that is OK, the row(s) of that Waybill No. (AWB) in the tab get:
//   flag_check     "true"
//   flag_ref       "true"   Ref Check (found)
//   flag_cross     "true"   Cross Ref Check (match, 2 or 3 points)
//   check_datetime YYYYMMDD_HHMMSS of the latest OK check (time of the handheld when it sends one, else of the server)
// Only "true" is ever written to a flag column (valueInputOption RAW, so it stays the text "true"), and only the flag of the
// mode that checked: a box checked in both modes keeps both flags, and check_datetime moves to the latest check.
// Columns are found by their header in row 1; a missing header uses the default column (I / J / K / L) and the header is
// written there, unless that cell already holds another header (then nothing is written and the error is shown).
const CHECK_COLS = [
  // key, header (normalised), header to write, default column index (0 = A)
  ['check', 'flagcheck', 'flag_check', 8],
  ['ref', 'flagref', 'flag_ref', 9],
  ['cross', 'flagcross', 'flag_cross', 10],
  ['at', 'checkdatetime', 'check_datetime', 11],
];
const CHECK_TZ = (process.env.CHECK_TZ || 'Asia/Bangkok').trim();
const STAMP = /^\d{8}_\d{6}$/;
/** YYYYMMDD_HHMMSS of d in the time zone tz. */
function stamp(d = new Date(), tz = CHECK_TZ) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}${p.month}${p.day}_${p.hour}${p.minute}${p.second}`;
}
const stampMs = (s) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(9, 11), +s.slice(11, 13), +s.slice(13, 15));
/**
 * The check time to write: the handheld's own time (YYYYMMDD_HHMMSS) when it is a real date within 24 hours of the
 * server's clock, else the server's time.
 */
function checkTime(v, now = new Date()) {
  const server = stamp(now);
  const s = String(v ?? '').trim();
  if (!STAMP.test(s)) return server;
  const ms = stampMs(s);
  if (Number.isNaN(ms) || stamp(new Date(ms), 'UTC') !== s) return server; // e.g. 20261332_250000
  return Math.abs(ms - stampMs(server)) <= 24 * 3600 * 1000 ? s : server;
}
/** Column letter of each check column from the header row (raw values), and the header to write for missing ones. */
function checkColumns(head, tab = 'DATA') {
  const names = head.map(norm);
  const out = {};
  for (const [k, key, title, def] of CHECK_COLS) {
    const i = names.indexOf(key);
    if (i >= 0) { out[k] = { col: letter(i), header: null }; continue; }
    if (text(head[def])) throw new Error(`คอลัมน์ ${letter(def)} ใน sheet "${tab}" มีหัวคอลัมน์ "${text(head[def])}" อยู่แล้ว กรุณาเพิ่มหัวคอลัมน์ ${title}`);
    out[k] = { col: letter(def), header: title };
  }
  return out;
}

/**
 * Writes the check flags of these entries ([{ wb, ref, cross, at }]) to the rows of their AWB.
 * Returns { rows: rows written, missing: entries whose AWB is not in the sheet (e.g. imported from a file) }.
 */
async function writeChecks(cfg, entries) {
  if (!entries.length) return { rows: 0, missing: 0 };
  const head = (await api(cfg, `/values/${encodeURIComponent(range(cfg, '1:1'))}?valueRenderOption=UNFORMATTED_VALUE`)).values?.[0] || [];
  const awbIdx = head.map(norm).findIndex((h) => COLS.waybill.includes(h));
  if (awbIdx < 0) throw new Error(`หัวคอลัมน์ใน sheet "${cfg.tab}" ไม่ครบ ต้องมี: AWB`);
  const cols = checkColumns(head, cfg.tab);
  const awb = letter(awbIdx);
  const col = (await api(cfg, `/values/${encodeURIComponent(range(cfg, `${awb}2:${awb}`))}?majorDimension=COLUMNS&valueRenderOption=UNFORMATTED_VALUE`)).values?.[0] || [];
  const lines = new Map(); // AWB (cleaned like the import, upper case) -> sheet lines
  col.forEach((v, i) => {
    const w = barcode.waybill(text(v), { layout: false }).toUpperCase();
    if (!w) return;
    if (!lines.has(w)) lines.set(w, []);
    lines.get(w).push(i + 2);
  });
  const data = [];
  const put = (c, line, v) => data.push({ range: range(cfg, `${c}${line}`), values: [[v]] });
  let rows = 0; let missing = 0;
  for (const e of entries) {
    const ls = lines.get(String(e.wb).toUpperCase());
    if (!ls) { missing++; continue; }
    for (const l of ls) {
      put(cols.check.col, l, 'true');
      if (e.ref) put(cols.ref.col, l, 'true');
      if (e.cross) put(cols.cross.col, l, 'true');
      put(cols.at.col, l, e.at);
      rows++;
    }
  }
  if (rows) for (const c of Object.values(cols)) if (c.header) put(c.col, 1, c.header);
  for (let i = 0; i < data.length; i += 500) {
    await api(cfg, '/values:batchUpdate', { method: 'POST', body: JSON.stringify({ valueInputOption: 'RAW', data: data.slice(i, i + 500) }) });
  }
  return { rows, missing };
}

// ---------- labels read from PDFs (Import Waybill) -> ocr_box / ocr_waybill / Remark ----------
const RED = { red: 0.96, green: 0.4, blue: 0.4 };
/** Compares the labels with the sheet and writes what changed (labelsheet.js). Returns { results, written }. */
async function writeLabels(cfg, labels) {
  const values = (await api(cfg, `/values/${encodeURIComponent(range(cfg, 'A:ZZ'))}?majorDimension=ROWS&valueRenderOption=UNFORMATTED_VALUE`)).values || [];
  const head = values[0] || []; const names = head.map(norm);
  const col = {
    box: names.findIndex((h) => COLS.box.includes(h)), awb: names.findIndex((h) => COLS.waybill.includes(h)),
    ocrBox: names.indexOf('ocrbox'), ocrAwb: names.indexOf('ocrwaybill'),
    remark: head.findIndex((h) => REMARK_NAMES.includes(text(h).toLowerCase())),
  };
  if (col.box < 0 || col.awb < 0 || col.ocrBox < 0 || col.ocrAwb < 0) throw new Error(`หัวคอลัมน์ใน sheet "${cfg.tab}" ไม่ครบ ต้องมี: CTN NO., AWB, ocr_box, ocr_waybill`);
  const at = (v, k) => (col[k] < 0 ? '' : text(v[col[k]]));
  const rows = [];
  for (let i = 1; i < values.length; i++) {
    const v = values[i] || []; const r = { line: i + 1, box: at(v, 'box'), awb: at(v, 'awb'), remark: at(v, 'remark'), ocrBox: at(v, 'ocrBox'), ocrAwb: at(v, 'ocrAwb') };
    if (r.box || r.awb || r.ocrBox || r.ocrAwb) rows.push(r);
  }
  const { results, writes } = compare(rows, labels);
  if (!writes.length) return { results, written: 0 };
  const { sheets } = await api(cfg, '?fields=sheets.properties(sheetId,title)');
  const sheetId = sheets.map((s) => s.properties).find((s) => s.title === cfg.tab).sheetId;
  // value and colour of a cell go together, all rows of a request or none
  const cell = (line, c, value, red) => ({ updateCells: {
    start: { sheetId, rowIndex: line - 1, columnIndex: c }, fields: red == null ? 'userEnteredValue' : 'userEnteredValue,userEnteredFormat.backgroundColor',
    rows: [{ values: [{ ...(value ? { userEnteredValue: { stringValue: value } } : {}), ...(red ? { userEnteredFormat: { backgroundColor: RED } } : {}) }] }],
  } });
  const before = new Map(rows.map((r) => [r.line, r.remark]));
  const requests = writes.flatMap((w) => [
    cell(w.line, col.ocrBox, w.ocrBox, w.bad === 'box'), cell(w.line, col.ocrAwb, w.ocrAwb, w.bad === 'awb'),
    ...(col.remark >= 0 && before.get(w.line) !== w.remark ? [cell(w.line, col.remark, w.remark, null)] : []),
  ]);
  for (let i = 0; i < requests.length; i += 600) await api(cfg, ':batchUpdate', { method: 'POST', body: JSON.stringify({ requests: requests.slice(i, i + 600) }) });
  return { results, written: writes.length };
}

// ---------- connector ----------
module.exports = function sheetConnector({ db, log }) {
  const cfg = config();
  const enabled = Boolean(cfg.id && cfg.keyFile);
  const st = {
    enabled, tab: cfg.tab, every: cfg.every, running: false, lastCheckAt: null, lastTryAt: null, rows: null, pending: 0, lastError: null, lastImport: null,
  };
  let user = null;               // the "Google Sheet Connector" user that imports are saved under
  let seenErrors = new Set();    // error rows of the previous check
  // rows imported whose flag could not be written yet (e.g. the sheet is shared as Viewer): key -> "true" / "false".
  // They are not imported again, only the flag is retried.
  const unflagged = new Map();
  const reasons = new Map();     // key -> why a "false" row could not be imported (written to remark with the flag)
  let lastLoggedError = null;
  let timer = null;

  // A user row for the connector: hidden like a deleted user (not in the users list, cannot sign in),
  // but uploads / history show its name.
  async function connectorUser() {
    if (user) return user;
    const [[u]] = await db.query('SELECT id, email FROM users WHERE email=? ORDER BY id LIMIT 1', [CONNECTOR_EMAIL]);
    if (u) { user = u; return u; }
    const [r] = await db.query("INSERT INTO users (email, name, role, status, deleted_at) VALUES (?, ?, 'user', 'disabled', NOW())", [CONNECTOR_EMAIL, CONNECTOR_NAME]);
    user = { id: r.insertId, email: CONNECTOR_EMAIL };
    return user;
  }
  const logAs = async (meta, ref) => log({ ip: null }, 'import_sheet', meta, ref, await connectorUser());

  // ---- check flags: OK checks wait here (per AWB) and are written in one batch a few seconds later ----
  // A scan burst becomes one sheet read + one write (Sheets API quota). Lost on restart (in memory, like the import queue).
  const checksOn = enabled && process.env.SHEET_CHECK_FLAGS !== 'false';
  const checkEvery = Math.max(2, Number(process.env.SHEET_CHECK_FLUSH_SECONDS) || 5) * 1000;
  const checks = new Map(); // AWB (upper case) -> { wb, ref, cross, at }
  const cst = { enabled: checksOn, pending: 0, written: 0, missing: 0, lastAt: null, lastError: null };
  let checkTimer = null; let checkBusy = false;
  const merge = (k, e) => {
    const cur = checks.get(k);
    if (!cur) { checks.set(k, { ...e }); return; }
    cur.ref = cur.ref || e.ref; cur.cross = cur.cross || e.cross;
    if (e.at > cur.at) cur.at = e.at; // YYYYMMDD_HHMMSS sorts as text
  };
  const scheduleChecks = (ms) => {
    if (checkTimer) return;
    checkTimer = setTimeout(() => { checkTimer = null; flushChecks(); }, ms);
    if (checkTimer.unref) checkTimer.unref();
  };
  /** An OK check: mode 'ref' | 'cross', waybills = Waybill No. checked, at = YYYYMMDD_HHMMSS (checkTime()). */
  function recordCheck({ mode, waybills, at }) {
    if (!checksOn || (mode !== 'ref' && mode !== 'cross')) return;
    const when = STAMP.test(String(at || '')) ? at : stamp();
    for (const wb of new Set((waybills || []).filter(Boolean).map(String))) {
      merge(wb.toUpperCase(), { wb, ref: mode === 'ref', cross: mode === 'cross', at: when });
    }
    // a sheet that cannot be written for a long time: keep the newest 20000
    if (checks.size > 20000) [...checks.keys()].slice(0, checks.size - 20000).forEach((k) => checks.delete(k));
    cst.pending = checks.size;
    if (checks.size) scheduleChecks(cst.lastError ? 30000 : checkEvery);
  }
  async function flushChecks() {
    if (!checks.size) return null;
    if (checkBusy) { scheduleChecks(checkEvery); return null; }
    checkBusy = true;
    const batch = new Map(checks); checks.clear();
    try {
      const r = await writeChecks(cfg, [...batch.values()]);
      cst.written += r.rows; cst.missing += r.missing; cst.lastAt = new Date(); cst.lastError = null;
      return r;
    } catch (e) {
      // back in the queue; a newer check of the same AWB keeps its flags and the later time
      for (const [k, e0] of batch) merge(k, e0);
      cst.lastError = e.message;
      console.error('google sheet check flags', e.message);
      return { error: e.message };
    } finally {
      checkBusy = false;
      cst.pending = checks.size;
      if (checks.size) scheduleChecks(cst.lastError ? 30000 : checkEvery);
    }
  }

  // ---- labels read from PDFs: compared right after an import, after the connector imported new rows, and every 10 minutes
  // while a label does not agree with the sheet yet (its row may be added or corrected later), for 14 days ----
  const lst = { lastAt: null, lastError: null };
  let labelBusy = false; let labelAgain = false; let labelTryAt = 0;
  async function syncLabels() {
    if (!enabled) return null;
    if (labelBusy) { labelAgain = true; return null; }
    labelBusy = true; labelTryAt = Date.now();
    try {
      do {
        labelAgain = false;
        const [labels] = await db.query(`SELECT id, box_no, waybill_no, file, sheet_state, sheet_note FROM waybill_labels
          WHERE sheet_state<>'match' AND created_at > NOW() - INTERVAL 14 DAY ORDER BY id LIMIT 5000`);
        if (!labels.length) break;
        const r = await writeLabels(cfg, labels);
        const old = new Map(labels.map((l) => [l.id, l]));
        for (const x of r.results) {
          const l = old.get(x.id);
          // file=?: not when the label was imported again meanwhile
          if (l.sheet_state !== x.state || l.sheet_note !== x.note) await db.query('UPDATE waybill_labels SET sheet_state=?, sheet_note=? WHERE id=? AND file=?', [x.state, x.note && x.note.slice(0, 255), x.id, l.file]);
        }
        lst.lastAt = new Date(); lst.lastError = null;
      } while (labelAgain);
    } catch (e) {
      lst.lastError = e.message;
      console.error('google sheet labels', e.message);
    } finally { labelBusy = false; }
    return lst;
  }

  /** One check. manual = an admin pressed "ตรวจ Sheet ตอนนี้" (error rows get "false" at once). */
  async function check({ manual = false, by = null } = {}) {
    if (!enabled) return { error: 'ยังไม่ได้ตั้งค่า Google Sheet connector' };
    if (st.running) return { busy: true };
    st.running = true;
    st.lastTryAt = new Date();
    try {
      const sheet = await readSheet(cfg);
      st.lastCheckAt = new Date(); st.rows = sheet.rows.length; st.lastError = null; lastLoggedError = null;

      const open = sheet.rows.filter((r) => !r.flagged).map((r) => buildRow(r.line, r.box, r.waybill, r.date)).filter(Boolean);
      for (const r of open) r.key = keyOf(r);
      const reflag = open.filter((r) => unflagged.has(r.key));
      const fresh = open.filter((r) => !unflagged.has(r.key));
      const errs = new Set(fresh.filter((r) => r.errors.length).map((r) => r.key));
      const take = fresh.filter((r) => !r.errors.length || manual || seenErrors.has(r.key));
      seenErrors = errs;
      st.pending = fresh.filter((r) => !r.errors.length).length;

      // write the flags; a row's flag is written only while that line still holds the same data
      // (someone may have inserted / deleted rows meanwhile). Returns { true: n, false: n }.
      let flagError = null;
      const flag = async (rows, current) => {
        const at = new Map(current.rows.map((r) => [r.line, r]));
        const same = (r) => { const x = at.get(r.line); const b = x && buildRow(x.line, x.box, x.waybill, x.date); return b && keyOf(b) === r.key; };
        const n = { true: 0, false: 0 };
        for (const v of ['true', 'false']) {
          const list = rows.filter((r) => unflagged.get(r.key) === v);
          const lines = list.filter(same).map((r) => r.line);
          // "false": the reason goes into remark; "true": a reason left from an earlier "false" is taken out
          const remarks = [];
          if (current.remarkCol) {
            for (const r of list.filter(same)) {
              const old = at.get(r.line).remark;
              const value = v === 'false' ? withReason(old, reasons.get(r.key) || 'ข้อมูลไม่ถูกต้อง') : okRemark(old, spaceNote(at.get(r.line)));
              if (value !== old) remarks.push({ line: r.line, value });
            }
          }
          try {
            n[v] = await writeFlags(cfg, current.flagCol, lines, v, { remarkCol: current.remarkCol, remarks });
            list.forEach((r) => { unflagged.delete(r.key); reasons.delete(r.key); });
          } catch (e) { flagError = e.message; }
        }
        return n;
      };
      if (reflag.length) await flag(reflag, sheet);
      if (!take.length) { if (flagError) st.lastError = flagError; return { nothing: true }; }

      const res = await lock.withLock('sheet', CONNECTOR_EMAIL, async () => saveImport(db, {
        rows: take, userId: (await connectorUser()).id, filename: `Google Sheet: ${cfg.tab}`, dupes: 'last',
      }));
      if (res.failed) {
        st.lastError = res.failed;
        await logAs({ sheet: cfg.tab, failed: 1, msg: res.failed.slice(0, 200), by }, `/upload/${res.uploadId}`);
        return res;
      }
      for (const r of take) {
        unflagged.set(r.key, r.status === 'error' ? 'false' : 'true');
        if (r.status === 'error') reasons.set(r.key, r.message || r.errors.join(', '));
      }
      if (unflagged.size > 50000) [...unflagged.keys()].slice(0, unflagged.size - 50000).forEach((k) => { unflagged.delete(k); reasons.delete(k); });

      let n = { true: 0, false: 0 };
      try { n = await flag(take, await readSheet(cfg)); } catch (e) { flagError = e.message; }
      if (flagError) st.lastError = flagError;
      const saved = take.filter((r) => r.status !== 'error').length;
      st.pending = Math.max(0, st.pending - saved);
      st.lastImport = { at: new Date(), uploadId: res.uploadId, ...res.counts, flagged: n.true, flaggedFalse: n.false };
      await logAs({
        sheet: cfg.tab, ...res.counts, flagged: n.true, flagged_false: n.false, flag_error: flagError ? flagError.slice(0, 200) : undefined, by,
      }, `/upload/${res.uploadId}`);
      return { ...res, flagged: n.true, flagError };
    } catch (e) {
      st.lastError = e.message;
      console.error('google sheet', e.message);
      if (e.message !== lastLoggedError) { // the same problem is logged once, not every minute
        lastLoggedError = e.message;
        await logAs({ sheet: cfg.tab, failed: 1, msg: e.message.slice(0, 200), by });
      }
      return { error: e.message };
    } finally {
      st.running = false;
    }
  }

  function start() {
    if (!enabled) { console.log('google sheet connector: off (GOOGLE_SHEET_ID / GOOGLE_SERVICE_ACCOUNT_FILE not set)'); return; }
    console.log(`google sheet connector: tab "${cfg.tab}", every ${cfg.every}s`);
    const loop = async () => {
      const r = await check().catch((e) => console.error('google sheet', e));
      if ((r && r.uploadId) || Date.now() - labelTryAt > (lst.lastError ? 60 * 1000 : 10 * 60 * 1000)) await syncLabels();
      timer = setTimeout(loop, cfg.every * 1000);
    };
    timer = setTimeout(loop, 10000);
  }
  const stop = () => clearTimeout(timer);

  /** Status for the import history page. */
  const local = (d) => (d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${d.toTimeString().slice(0, 8)}` : null);
  const status = () => ({
    ...st, lastCheckAt: local(st.lastCheckAt), lastImport: st.lastImport && { ...st.lastImport, at: local(st.lastImport.at) }, lock: lock.state().busy?.who || null,
    checks: { ...cst, lastAt: local(cst.lastAt) },
    labels: { ...lst, lastAt: local(lst.lastAt) },
  });

  /**
   * Live status for the indicator at the top center of every page (_head.ejs, polled from /api/sheet/status):
   *   off    not set up             wait   set up, first check not done yet
   *   busy   reading / importing    ok     the last check reached the Google Sheet API
   *   error  the last check failed  stale  no check finished for 3 poll intervals (+30 s)
   * Ages are in seconds, counted on the server (the browser clock may be off).
   */
  function live() {
    const now = Date.now();
    const ago = (d) => (d ? Math.max(0, Math.round((now - d.getTime()) / 1000)) : null);
    let state = 'ok';
    if (!enabled) state = 'off';
    else if (st.running || lock.state().busy?.who === 'sheet') state = 'busy';
    else if (st.lastError) state = 'error';
    else if (!st.lastCheckAt) state = 'wait';
    else if (ago(st.lastCheckAt) > cfg.every * 3 + 30) state = 'stale';
    return {
      state, every: cfg.every, tab: cfg.tab, okAgo: ago(st.lastCheckAt), tryAgo: ago(st.lastTryAt), pending: st.pending, error: st.lastError,
    };
  }

  /** Routes: admins can check the sheet now (button on the import history page); everyone signed in reads the live status. */
  function routes(app, { auth, admin, flash }) {
    app.get('/api/sheet/status', auth, (req, res) => {
      const s = live();
      res.set('Cache-Control', 'no-store').json({ ...s, error: s.error ? req.t(s.error) : null });
    });

    app.post('/import/sheet', auth, admin, async (req, res) => {
      const r = await check({ manual: true, by: req.user.email });
      await syncLabels();
      await flushChecks(); // check flags waiting in the queue are written now too (errors show on the card)
      if (r.error) flash(req, 'error', req.t(r.error));
      else if (r.busy) flash(req, 'ok', req.t('กำลังตรวจ Google Sheet อยู่แล้ว'));
      else if (r.nothing) flash(req, 'ok', req.t('ไม่มีแถวใหม่ใน Google Sheet'));
      else if (r.failed) flash(req, 'error', req.t(r.failed));
      else flash(req, r.flagError ? 'error' : 'ok', req.t('Import จาก Google Sheet แล้ว {n} แถว', { n: r.counts.n })
        + (r.flagError ? ' · ' + req.t('เขียน flag_upload ไม่สำเร็จ: ') + req.t(r.flagError) : ''));
      res.redirect('/upload');
    });
  }

  return { check, start, stop, status, live, routes, recordCheck, flushChecks, syncLabels, CONNECTOR_EMAIL };
};

module.exports.CONNECTOR_EMAIL = CONNECTOR_EMAIL;
module.exports.writeFlags = writeFlags;
module.exports.readSheet = readSheet;
module.exports.letter = letter;
module.exports.withReason = withReason;
module.exports.ownRemark = ownRemark;
module.exports.isReason = isReason;
module.exports.okRemark = okRemark;
module.exports.spaceNote = spaceNote;
module.exports.writeChecks = writeChecks;
module.exports.writeLabels = writeLabels;
module.exports.checkColumns = checkColumns;
module.exports.checkTime = checkTime;
module.exports.stamp = stamp;
module.exports.accessToken = accessToken;
