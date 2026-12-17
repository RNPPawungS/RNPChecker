// Manage Data › ชั่งน้ำหนัก › "Map ไฟล์ Dimension" (the button after "ส่งออก Excel").
//
// The user uploads an Excel file that lists boxes (a "Box No" column, e.g. 20261217-143552_WeightDimension.xlsx with
// Code | Box No | Weight (kg) | Length (cm) | Width (cm) | Height (cm)). Each Box No is looked up in the dimensions table;
// for a box that is saved, its weight / length / width / height are written into the row and those cells and the Box No
// cell are filled green. The rest of the file (other columns, sheets and styles) is kept as it was.
// The finished file is kept in memory for 30 minutes and downloaded as <name>_mapped.xlsx.
//
// POST /data/dimension/map answers as a stream of JSON lines, one per step, so the page can show in detail what is happening:
//   {"step":"read", ...} {"step":"header", ...} {"step":"boxes", ...} {"step":"lookup", ...} {"step":"map", ...} {"step":"write", ...}
//   and at the end {"done":true, token, name, summary, rows} or {"error":"..."}.
const crypto = require('crypto');
const multer = require('multer');
const ExcelJS = require('exceljs');
const barcode = require('./barcode');

const GREEN = 'FF92D050';
const KEEP_MS = 30 * 60 * 1000;
const FIELDS = [['weight', 'Weight (kg)'], ['length', 'Length (cm)'], ['width', 'Width (cm)'], ['height', 'Height (cm)']];
const key = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** text of a cell whatever its type (rich text, formula result, hyperlink, number) */
function text(cell) {
  const v = cell.value;
  if (v == null) return '';
  if (typeof v === 'object') {
    if (v.richText) return v.richText.map((r) => r.text).join('');
    if ('result' in v) return String(v.result ?? '');
    if (v.text != null) return String(typeof v.text === 'object' && v.text.richText ? v.text.richText.map((r) => r.text).join('') : v.text);
    if (v instanceof Date) return v.toISOString();
  }
  return String(v);
}

/** the row with a "Box No" cell (first 30 rows of the sheet) and the columns of Box No / Weight / Length / Width / Height */
function findHeader(ws) {
  for (let r = 1; r <= Math.min(30, ws.rowCount); r++) {
    const row = ws.getRow(r);
    const cols = {};
    row.eachCell({ includeEmpty: false }, (c, col) => {
      const k = key(text(c));
      if (!k) return;
      if ((k === 'boxno' || k === 'boxnumber' || k === 'box') && !cols.box) cols.box = col;
      for (const [f] of FIELDS) if (k.startsWith(f) && !cols[f]) cols[f] = col;
    });
    if (cols.box) return { row: r, cols };
  }
  return null;
}

const sanitize = (name) => name.replace(/[\\/:*?"<>|\u0000-\u001F]/g, '_');
/** 20261217-143552_WeightDimension.xlsx -> 20261217-143552_WeightDimension_mapped.xlsx */
const mappedName = (name) => {
  const m = /^(.*?)(\.xlsx|\.xlsm)?$/i.exec(sanitize(name || 'WeightDimension.xlsx'));
  return `${m[1] || 'WeightDimension'}_mapped${m[2] || '.xlsx'}`;
};

module.exports = function dimmap(app, { db, auth, log }) {
  const up = multer({
    storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 1 },
    fileFilter: (_r, f, cb) => cb(null, /\.(xlsx|xlsm)$/i.test(f.originalname)),
  });
  const done = new Map(); // token -> { buf, name, user, at }
  setInterval(() => { const old = Date.now() - KEEP_MS; for (const [k, v] of done) if (v.at < old) done.delete(k); }, 60000).unref();

  app.post('/data/dimension/map', auth, (req, res, next) => up.single('file')(req, res, (e) => {
    if (e) return res.status(400).json({ error: e.code === 'LIMIT_FILE_SIZE' ? req.t('ไฟล์ใหญ่เกิน 20 MB') : e.message });
    next();
  }), async (req, res) => {
    const t = req.t;
    if (!req.file) return res.status(400).json({ error: t('กรุณาเลือกไฟล์ Excel (.xlsx)') });
    const file = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    res.set({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    const send = (o) => res.write(JSON.stringify(o) + '\n');
    const t0 = Date.now();
    try {
      // 1. read the workbook
      send({ step: 'read', state: 'run', msg: t('กำลังอ่านไฟล์ {file} ({kb} KB)', { file, kb: (req.file.size / 1024).toFixed(1) }) });
      const wb = new ExcelJS.Workbook();
      try { await wb.xlsx.load(req.file.buffer); } catch (e) { console.error('dimension map read', e.message); throw new Error(t('อ่านไฟล์ Excel ไม่ได้ ไฟล์อาจเสียหรือไม่ใช่ .xlsx')); }
      // a file without xl/theme (exported by other systems): ExcelJS would still link theme1.xml without writing it,
      // and Excel then asks to repair the file ("Removed Records: Document Theme"); let it write its default theme
      if (!wb._themes || !Object.keys(wb._themes).length) wb._themes = undefined;
      // the first sheet that has a Box No header
      let ws = null; let head = null;
      for (const s of wb.worksheets) { const h = findHeader(s); if (h) { ws = s; head = h; break; } }
      send({ step: 'read', state: 'ok', msg: t('อ่านไฟล์แล้ว: {s} sheet', { s: wb.worksheets.length }) + (ws ? ` · ${t('ใช้ sheet "{name}"', { name: ws.name })}` : '') });

      // 2. header
      if (!ws) throw new Error(t('ไม่พบคอลัมน์ "Box No" ในไฟล์ (ดูหัวตารางใน 30 แถวแรก)'));
      const added = [];
      let last = 0; ws.getRow(head.row).eachCell({ includeEmpty: false }, (_c, col) => { last = Math.max(last, col); });
      for (const [f, label] of FIELDS) {
        if (head.cols[f]) continue;
        head.cols[f] = ++last; // missing column: added at the end of the header
        const hc = ws.getRow(head.row).getCell(last);
        hc.value = label; hc.style = { ...hc.style, font: { bold: true } };
        added.push(label);
      }
      const L = (c) => ws.getColumn(c).letter;
      send({ step: 'header', state: 'ok', msg: t('หัวตารางแถว {r}: Box No = คอลัมน์ {b} · Weight {w} · Length {l} · Width {wd} · Height {h}',
        { r: head.row, b: L(head.cols.box), w: L(head.cols.weight), l: L(head.cols.length), wd: L(head.cols.width), h: L(head.cols.height) })
        + (added.length ? ` · ${t('เพิ่มคอลัมน์ที่ไม่มี: {c}', { c: added.join(', ') })}` : '') });

      // 3. Box No of each row
      const items = []; let empty = 0;
      for (let r = head.row + 1; r <= ws.rowCount; r++) {
        const raw = text(ws.getRow(r).getCell(head.cols.box)).trim();
        if (!raw) { empty++; continue; }
        items.push({ r, raw, forms: barcode.forms(raw).filter(Boolean) });
      }
      const all = [...new Set(items.flatMap((i) => i.forms))];
      send({ step: 'boxes', state: 'ok', msg: t('พบ Box No {n} แถว ({u} เลขไม่ซ้ำ)', { n: items.length, u: new Set(items.map((i) => i.forms[0])).size })
        + (empty ? ` · ${t('ข้ามแถวว่าง {e} แถว', { e: empty })}` : '') });
      if (!items.length) throw new Error(t('ไม่มี Box No ในไฟล์'));

      // 4. look them up, 500 at a time
      const found = new Map();
      for (let i = 0; i < all.length; i += 500) {
        const part = all.slice(i, i + 500);
        send({ step: 'lookup', state: 'run', p: i, of: all.length, msg: t('ค้นหาในระบบ {p} / {n} เลข · พบแล้ว {f}', { p: i, n: all.length, f: found.size }) });
        const [rows] = await db.query('SELECT box_no, weight, length, width, height, updated_at FROM dimensions WHERE box_no IN (?)', [part]);
        rows.forEach((r) => found.set(r.box_no, r));
        send({ step: 'lookup', state: i + 500 >= all.length ? 'ok' : 'run', p: Math.min(all.length, i + 500), of: all.length,
          msg: t('ค้นหาในระบบ {p} / {n} เลข · พบแล้ว {f}', { p: Math.min(all.length, i + 500), n: all.length, f: found.size }) });
      }

      // 5. write the values and colour the cells
      const fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: GREEN }, bgColor: { argb: GREEN } };
      const paint = (cell) => { cell.style = { ...cell.style, fill }; };
      const out = []; let ok = 0;
      const every = Math.max(1, Math.ceil(items.length / 20));
      items.forEach((it, n) => {
        const d = it.forms.map((f) => found.get(f)).find(Boolean);
        const row = ws.getRow(it.r);
        if (d) {
          ok++;
          paint(row.getCell(head.cols.box));
          for (const [f] of FIELDS) {
            const c = row.getCell(head.cols[f]);
            c.value = Math.round(Number(d[f]) * 100) / 100;
            if (!c.numFmt || c.numFmt === 'General' || c.numFmt === '@') c.numFmt = '0.00';
            paint(c);
          }
          row.commit();
        }
        out.push({ r: it.r, box: it.raw, ok: !!d, ...(d ? { w: Number(d.weight), l: Number(d.length), wd: Number(d.width), h: Number(d.height) } : {}) });
        if ((n + 1) % every === 0 || n + 1 === items.length) {
          send({ step: 'map', state: n + 1 === items.length ? 'ok' : 'run', p: n + 1, of: items.length,
            msg: t('Map ข้อมูล {p} / {n} แถว · ตรง {ok} · ไม่พบ {miss}', { p: n + 1, n: items.length, ok, miss: n + 1 - ok }) });
        }
      });

      // 6. the finished file
      send({ step: 'write', state: 'run', msg: t('กำลังสร้างไฟล์ที่สมบูรณ์') });
      const buf = Buffer.from(await wb.xlsx.writeBuffer());
      const name = mappedName(file);
      const token = crypto.randomBytes(16).toString('hex');
      done.set(token, { buf, name, user: req.user.id, at: Date.now() });
      send({ step: 'write', state: 'ok', msg: t('สร้างไฟล์ {name} แล้ว ({kb} KB)', { name, kb: (buf.length / 1024).toFixed(1) }) });
      log(req, 'dim_map', { file, n: items.length, ok, miss: items.length - ok });
      send({ done: true, token, name, ms: Date.now() - t0, summary: { rows: items.length, ok, miss: items.length - ok, empty }, rows: out });
    } catch (e) {
      console.error('dimension map', e.message);
      log(req, 'dim_map', { file, failed: 1, msg: String(e.message).slice(0, 200) });
      send({ error: e.message });
    }
    res.end();
  });

  app.get('/data/dimension/map/:token([0-9a-f]{32})', auth, (req, res) => {
    const f = done.get(req.params.token);
    if (!f || f.user !== req.user.id) return res.status(404).send(req.t('ไฟล์หมดอายุแล้ว กรุณา Map ใหม่อีกครั้ง'));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const ascii = f.name.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
    res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(f.name)}`);
    res.end(f.buf);
  });
};
module.exports.mappedName = mappedName;
module.exports.findHeader = findHeader;
