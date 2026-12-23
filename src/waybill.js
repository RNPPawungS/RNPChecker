// Manage Data › "Import Waybill (PDF)": Waybill No. and Box No. are read from a PDF of shipping labels (labelread.js), shown for
// checking, and then imported like an uploaded Excel file (importcore.js, import history).
// Maintenance › "Template ใบปะหน้า": where the numbers are on each kind of label (table waybill_templates, migration 011).
//
// POST /data/waybill/read answers as JSON lines: {"pages":n} {"row":{...}} ... {"done":true,"token":...} or {"error":"..."}.
// After the import each page is kept as a single label file (labels.js) and compared with the Google Sheet (sheet.js syncLabels).
// The uploaded PDF and a sample for setting the zones only stay in memory, for 30 minutes.
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const { openPdf, readPage, renderPage, checkZones } = require('./labelread');
const { saveImport } = require('./importcore');
const { buildRow, toDate } = require('./parse');
const { boxForms, boxKey } = require('./barcode');
const lock = require('./lock');
const tspl = require('./tspl');

const KEEP_MS = 30 * 60 * 1000;
const MAX_PAGES = 2000;
const MAX_SAMPLES = 5; // sample PDFs kept in memory at a time
const MAX_READS = 10; // and PDFs read but not imported yet

module.exports = function waybill(app, { db, auth, admin, flash, log, labels, sheet }) {
  const up = multer({
    storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 1 },
    fileFilter: (_r, f, cb) => cb(null, /\.pdf$/i.test(f.originalname)),
  }).single('file');
  const pdfFile = (req, res, next) => up(req, res, (e) => {
    if (e) return res.status(400).json({ error: e.code === 'LIMIT_FILE_SIZE' ? req.t('ไฟล์ใหญ่เกิน 20 MB') : e.message });
    if (!req.file) return res.status(400).json({ error: req.t('กรุณาเลือกไฟล์ PDF') });
    next();
  });
  const json = express.json({ limit: '2mb' });
  const fileName = (req) => Buffer.from(req.file.originalname, 'latin1').toString('utf8');

  const reads = new Map(); // token -> { user, filename, size, buffer, pages, templates (page -> id), at } : read, not imported yet
  const samples = new Map(); // token -> { user, pdf, at }
  const dropSample = (k) => { const s = samples.get(k); samples.delete(k); if (s) s.pdf.loadingTask.destroy().catch(() => {}); };
  setInterval(() => {
    const old = Date.now() - KEEP_MS;
    for (const [k, v] of reads) if (v.at < old) reads.delete(k);
    for (const [k, v] of samples) if (v.at < old) dropSample(k);
  }, 60000).unref();

  const parse = (r) => ({ ...r, zones: JSON.parse(r.zones) });
  const list = async (onlyEnabled) => (await db.query(`SELECT * FROM waybill_templates ${onlyEnabled ? 'WHERE enabled=1' : ''} ORDER BY name`))[0].map(parse);

  // ---------- import ----------
  app.get('/data/waybill', auth, async (req, res, next) => {
    try { res.render('waybill', { templates: await list(true) }); } catch (e) { next(e); }
  });

  app.post('/data/waybill/read', auth, pdfFile, async (req, res) => {
    const t = req.t; const filename = fileName(req);
    res.set({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    const send = (o) => res.write(JSON.stringify(o) + '\n');
    let pdf = null;
    try {
      let templates = await list(true);
      if (req.body.template) templates = templates.filter((x) => String(x.id) === req.body.template);
      if (!templates.length) throw new Error(t('ไม่มี template ที่เปิดใช้งาน ตั้งค่าได้ที่ Maintenance'));
      try { pdf = await openPdf(req.file.buffer); } catch (e) { console.error('waybill pdf', e.message); throw new Error(t('อ่านไฟล์ PDF ไม่ได้ ไฟล์อาจเสียหรือมีรหัสผ่าน')); }
      if (pdf.numPages > MAX_PAGES) throw new Error(t('ไฟล์มีมากกว่า {n} หน้า กรุณาแบ่งไฟล์', { n: MAX_PAGES }));
      send({ pages: pdf.numPages });
      const rows = []; const used = {};
      for (let p = 1; p <= pdf.numPages; p++) {
        if (res.destroyed) return; // the user left the page
        const page = await pdf.getPage(p);
        const r = await readPage(page, templates);
        page.cleanup();
        if (r.template) used[p] = r.template.id;
        if (r.template) templates = [r.template, ...templates.filter((x) => x !== r.template)]; // the next page is most likely the same kind
        const row = { p, template: r.template ? r.template.name : null, waybill: r.waybill, box: r.box, boxes: r.boxes, warn: r.warn ? t(r.warn) : undefined, ocr: r.ocr || undefined, crop: r.crop || undefined };
        rows.push(row); send({ row });
      }
      // what is saved now under these numbers, so the page can tell new / updated rows apart
      const nums = [...new Set(rows.map((r) => r.waybill).filter(Boolean))]; const old = {};
      for (let i = 0; i < nums.length; i += 500) {
        const [f] = await db.query('SELECT waybill_no, box_no, operation_date FROM packings WHERE waybill_no IN (?)', [nums.slice(i, i + 500)]);
        f.forEach((x) => { old[x.waybill_no] = x.box_no; });
      }
      const boxes = [...new Set(rows.map((r) => r.box).filter(Boolean))]; const inBox = {};
      for (let i = 0; i < boxes.length; i += 500) {
        const [f] = await db.query('SELECT box_no, waybill_no FROM packings WHERE box_no IN (?)', [boxForms(boxes.slice(i, i + 500))]);
        f.forEach((x) => { (inBox[boxKey(x.box_no)] = inBox[boxKey(x.box_no)] || []).push(x.waybill_no); });
      }
      const token = crypto.randomBytes(16).toString('hex');
      while (reads.size >= MAX_READS) reads.delete(reads.keys().next().value);
      reads.set(token, { user: req.user.id, filename, size: req.file.size, buffer: req.file.buffer, pages: pdf.numPages, templates: used, at: Date.now() });
      send({ done: true, token, old, inBox });
    } catch (e) {
      console.error('waybill read', e.message);
      send({ error: e.message });
    } finally { if (pdf) pdf.loadingTask.destroy().catch(() => {}); }
    res.end();
  });

  /**
   * The data (Google Sheet / Excel) is right, the PDF may be wrong: a pair that disagrees with it is not saved but shown as an
   * error, and a pair that is there already keeps its Operation Date.
   */
  async function checkData(rows) {
    const up = (v) => v.toUpperCase();
    for (let i = 0; i < rows.length; i += 500) {
      const part = rows.slice(i, i + 500).filter((r) => !r.errors.length);
      if (!part.length) continue;
      const [found] = await db.query('SELECT box_no, waybill_no, operation_date FROM packings WHERE waybill_no IN (?) OR box_no IN (?)', [part.map((r) => r.waybill), boxForms(part.map((r) => r.box))]);
      for (const r of part) {
        const same = found.find((x) => up(x.waybill_no) === up(r.waybill));
        if (same && boxKey(same.box_no) === boxKey(r.box)) { r.date = same.operation_date; r.box = same.box_no; continue; }
        if (same) { r.errors.push(`Box No ใน pdf ไม่ถูกต้อง (ในระบบ: ${same.box_no})`); continue; }
        const inBox = found.filter((x) => boxKey(x.box_no) === boxKey(r.box)).map((x) => x.waybill_no);
        if (inBox.length) r.errors.push(`AWB ใน pdf ไม่ถูกต้อง (ในระบบ: ${inBox.slice(0, 5).join(', ')})`);
      }
    }
  }

  // { token, date, rows: [{ p, waybill, box }] } : the rows as checked (and corrected) by the user
  app.post('/data/waybill/save', auth, json, async (req, res) => {
    const t = req.t; const b = req.body || {};
    const f = reads.get(String(b.token));
    if (!f || f.user !== req.user.id) return res.status(404).json({ error: t('ข้อมูลที่อ่านไว้หมดอายุแล้ว กรุณาส่งไฟล์ใหม่อีกครั้ง') });
    if (!toDate(b.date)) return res.status(400).json({ error: t('กรุณาเลือก Operation Date') });
    const rows = (Array.isArray(b.rows) ? b.rows : []).slice(0, f.pages)
      .filter((r) => r && Number.isInteger(r.p) && r.p >= 1 && r.p <= f.pages)
      .map((r) => buildRow(r.p, String(r.box ?? ''), String(r.waybill ?? ''), String(b.date)));
    if (!rows.length) return res.status(400).json({ error: t('ไม่มีรายการที่เลือก') });
    reads.delete(b.token); // a second click must not import twice
    const started = Date.now();
    // while another import runs this waits in line; a space every 10 s keeps the connection open (see imports.js)
    res.status(200).set('Content-Type', 'application/json; charset=utf-8');
    const keep = setInterval(() => res.write(' '), 10000);
    try {
      const seen = new Set();
      const items = rows.filter((r) => !r.errors.length && !seen.has(r.waybill) && seen.add(r.waybill)).map((r) => ({ p: r.line, box: r.box, waybill: r.waybill, template: f.templates[r.line] }));
      const r = await lock.withLock('web', req.user.email, async () => {
        await checkData(rows);
        return saveImport(db, { rows, userId: req.user.id, filename: f.filename.slice(0, 255), size: f.size, started });
      });
      if (!r.failed) {
        try {
          const n = await labels.save(f.buffer, items, { uploadId: r.uploadId, userId: req.user.id });
          flash(req, 'ok', t('แยกใบปะหน้าตามเลขกล่องแล้ว {n} ใบ ดูได้ที่ จัดการข้อมูล › ใบปะหน้า', { n }));
        } catch (e) {
          console.error('waybill labels', e);
          flash(req, 'error', t('แยกใบปะหน้าไม่สำเร็จ: {msg}', { msg: e.message }));
        }
        sheet.syncLabels(); // in the background; the result shows on the label list
        await new Promise((ok) => { req.session.save(ok); });
      }
      log(req, 'import_waybill', r.failed ? { file: f.filename, failed: 1, msg: r.failed.slice(0, 200) } : { file: f.filename, ...r.counts }, `/upload/${r.uploadId}`);
      res.end(JSON.stringify({ redirect: `/upload/${r.uploadId}` }));
    } catch (e) {
      console.error('waybill save', e.message);
      reads.set(b.token, f);
      res.end(JSON.stringify({ error: e.message }));
    } finally { clearInterval(keep); }
  });

  // ---------- templates (Maintenance) ----------
  const NEW = { id: 0, name: '', enabled: 1, orient: 'auto', zones: { waybill: { x: 0.1, y: 0.1, w: 0.4, h: 0.05, re: '' }, box: { x: 0.1, y: 0.2, w: 0.4, h: 0.05, re: '' } } };

  app.get('/maintenance/waybill/:id(\\d+)', auth, admin, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const tpl = id ? (await list()).find((x) => x.id === id) : NEW;
      if (!tpl) { flash(req, 'error', req.t('ไม่พบ template นี้')); return res.redirect('/maintenance#waybill'); }
      res.render('waybill_template', { tpl });
    } catch (e) { next(e); }
  });

  app.post('/maintenance/waybill/:id(\\d+)', auth, admin, json, async (req, res) => {
    const t = req.t; const id = Number(req.params.id); const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 100);
    if (!name) return res.status(400).json({ error: t('กรุณาใส่ชื่อ template') });
    const z = checkZones(b.zones);
    if (z.error) return res.status(400).json({ error: t(z.error) });
    try {
      const args = [name, b.enabled ? 1 : 0, JSON.stringify(z.zones), tspl.ORIENTS.includes(b.orient) ? b.orient : 'auto', req.user.id];
      if (id) {
        const [r] = await db.query('UPDATE waybill_templates SET name=?, enabled=?, zones=?, orient=?, updated_by=? WHERE id=?', [...args, id]);
        if (!r.affectedRows) return res.status(404).json({ error: t('ไม่พบ template นี้') });
      } else await db.query('INSERT INTO waybill_templates (name, enabled, zones, orient, updated_by) VALUES (?,?,?,?,?)', args);
      log(req, 'waybill_template', { name, op: id ? 'edit' : 'add' });
      flash(req, 'ok', t('บันทึก template {name} แล้ว', { name }));
      req.session.save(() => res.json({ redirect: '/maintenance#waybill' }));
    } catch (e) {
      res.status(400).json({ error: e.code === 'ER_DUP_ENTRY' ? t('มี template ชื่อ {name} อยู่แล้ว', { name }) : e.message });
    }
  });

  app.post('/maintenance/waybill/:id(\\d+)/delete', auth, admin, async (req, res, next) => {
    try {
      const [[old]] = await db.query('SELECT name FROM waybill_templates WHERE id=?', [req.params.id]);
      if (old) {
        await db.query('DELETE FROM waybill_templates WHERE id=?', [req.params.id]);
        log(req, 'waybill_template', { name: old.name, op: 'delete' });
        flash(req, 'ok', req.t('ลบ {email} แล้ว', { email: old.name }));
      }
      res.redirect('/maintenance#waybill');
    } catch (e) { next(e); }
  });

  // a sample label: its picture to place the zones on, and a test read with the zones as they are on the screen
  app.post('/maintenance/waybill/sample', auth, admin, pdfFile, async (req, res) => {
    try {
      const pdf = await openPdf(req.file.buffer);
      for (const [k, v] of samples) if (v.user === req.user.id) dropSample(k);
      while (samples.size >= MAX_SAMPLES) dropSample(samples.keys().next().value);
      const token = crypto.randomBytes(16).toString('hex');
      samples.set(token, { user: req.user.id, pdf, at: Date.now() });
      res.json({ token, pages: pdf.numPages });
    } catch (e) {
      console.error('waybill sample', e.message);
      res.status(400).json({ error: req.t('อ่านไฟล์ PDF ไม่ได้ ไฟล์อาจเสียหรือมีรหัสผ่าน') });
    }
  });
  const samplePage = async (req, token, n) => {
    const s = samples.get(String(token));
    if (!s || s.user !== req.user.id || !(n >= 1 && n <= s.pdf.numPages)) return null;
    s.at = Date.now();
    return s.pdf.getPage(n);
  };
  app.get('/maintenance/waybill/sample/:token([0-9a-f]{32})/:page(\\d+).png', auth, admin, async (req, res, next) => {
    try {
      const page = await samplePage(req, req.params.token, Number(req.params.page));
      if (!page) return res.status(404).end();
      const canvas = await renderPage(page, 2);
      res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }).end(canvas.toBuffer('image/png'));
    } catch (e) { next(e); }
  });
  // the sample as it would be printed, 100 x 150 mm
  app.get('/maintenance/waybill/sample/:token([0-9a-f]{32})/:page(\\d+)/print.png', auth, admin, async (req, res, next) => {
    try {
      const n = Number(req.params.page);
      if (!await samplePage(req, req.params.token, n)) return res.status(404).end();
      const one = await samples.get(req.params.token).pdf.extractPages([{ document: null, includePages: [n - 1] }]);
      const pic = await tspl.labelBitmap(one, tspl.settings(), String(req.query.orient));
      res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }).end(await tspl.writePng(pic));
    } catch (e) { next(e); }
  });
  app.post('/maintenance/waybill/test', auth, admin, json, async (req, res) => {
    const b = req.body || {};
    const z = checkZones(b.zones);
    if (z.error) return res.status(400).json({ error: req.t(z.error) });
    try {
      const page = await samplePage(req, b.token, Number(b.page));
      if (!page) return res.status(404).json({ error: req.t('ไฟล์ตัวอย่างหมดอายุแล้ว กรุณาเลือกไฟล์ใหม่') });
      const r = await readPage(page, [{ zones: z.zones }]);
      res.json({ waybill: r.waybill, box: r.box, boxes: r.boxes, warn: r.warn && req.t(r.warn), ocr: r.ocr, texts: r.texts });
    } catch (e) { console.error('waybill test', e.message); res.status(500).json({ error: e.message }); }
  });

  return { list };
};
