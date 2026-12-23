// Labels split from an imported waybill PDF: one PDF file per label, named by its Box No. (table waybill_labels, migration 012), and
// next to it the black and white PNG that is printed, made after the import (or at the first print).
// They are printed from Ref Check on the XP-420B (tspl.js, public/xp420b.js) and compared with the Google Sheet (sheet.js syncLabels).
// The files hold names and addresses: they are only served to signed-in users and deleted after WAYBILL_LABEL_DAYS days.
const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const path = require('path');
const { openPdf, whichTemplate } = require('./labelread');
const barcode = require('./barcode');
const tspl = require('./tspl');

const DIR = (process.env.WAYBILL_LABEL_DIR || path.join(__dirname, '..', 'waybill-labels')).trim();
const DAYS = Math.max(0, Number(process.env.WAYBILL_LABEL_DAYS ?? 90) || 0);
const PER_PAGE = 50;
const STATES = { pending: 'รอเทียบกับ Sheet', match: 'ตรงกับ Sheet', mismatch: 'ไม่ตรงกับ Sheet', missing: 'ไม่พบใน Sheet', noawb: 'ใน Sheet ยังไม่มี AWB' };
const safe = (s) => String(s).replace(/[^0-9A-Za-z._-]/g, '_').slice(0, 64);

module.exports = function labels(app, { db, auth, log }) {
  // one picture for each way to print it. A plain .png is from before PDFium (wrong Chinese characters) and goes when a new one is made
  const PNG = { auto: '.v2', portrait: '.v3', landscape: '.v4' };
  const pngOf = (file, v) => path.basename(file).replace(/\.pdf$/, `${v}.png`);
  const unlink = (file) => Promise.all([path.basename(file), ...['', ...Object.values(PNG)].map((v) => pngOf(file, v))].map((f) => fs.promises.unlink(path.join(DIR, f)).catch((e) => { if (e.code !== 'ENOENT') console.error('label file', e.message); })));

  async function render(file, s, orient) {
    return tspl.labelBitmap(await fs.promises.readFile(path.join(DIR, path.basename(file))), s, orient);
  }
  /** How the template of a label wants it printed: auto, portrait or landscape. A label from before migration 014 gets its template now. */
  async function orientOf(l) {
    let id = l.template_id;
    if (id === null) {
      const [rows] = await db.query('SELECT id, zones FROM waybill_templates WHERE enabled=1 ORDER BY name');
      const pdf = await openPdf(await fs.promises.readFile(path.join(DIR, path.basename(l.file))));
      try { const t = await whichTemplate(await pdf.getPage(1), rows.map((r) => ({ id: r.id, zones: JSON.parse(r.zones) })), l.waybill_no); id = t ? t.id : 0; } finally { pdf.loadingTask.destroy().catch(() => {}); }
      await db.query('UPDATE waybill_labels SET template_id=?, updated_at=updated_at WHERE id=? AND file=?', [id, l.id, l.file]);
    }
    const [[t]] = id ? await db.query('SELECT orient FROM waybill_templates WHERE id=?', [id]) : [[]];
    return t ? t.orient : 'auto';
  }
  /** The PNG of a label; made now when it is not there yet. */
  async function png(file, orient) {
    const to = path.join(DIR, pngOf(file, PNG[orient]));
    try { return await fs.promises.readFile(to); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const data = await tspl.writePng(await render(file, tspl.settings(), orient));
    const part = `${to}.${crypto.randomBytes(4).toString('hex')}.part`; // never a half-written picture under the real name
    await fs.promises.writeFile(part, data, { mode: 0o640 }); await fs.promises.rename(part, to);
    fs.promises.unlink(path.join(DIR, pngOf(file, ''))).catch(() => {});
    return data;
  }
  // after an import, one at a time, so that the import does not wait for it
  let making = Promise.resolve();
  const makeLater = (files) => { for (const [f, orient] of files) making = making.then(() => png(f, orient)).catch((e) => { if (e.code !== 'ENOENT') console.error('label picture', f, e.message); }); };

  /** Saves the pages of a PDF as single labels: items = [{ p, box, waybill, template (its id) }]. A label read again replaces the old one. */
  async function save(buffer, items, { uploadId, userId }) {
    if (!items.length) return 0;
    await fs.promises.mkdir(DIR, { recursive: true, mode: 0o750 });
    const orients = new Map((await db.query('SELECT id, orient FROM waybill_templates'))[0].map((t) => [t.id, t.orient]));
    const pdf = await openPdf(buffer); const files = [];
    try {
      for (const it of items) {
        const data = await pdf.extractPages([{ document: null, includePages: [it.p - 1] }]);
        const file = `${safe(it.box)}_${safe(it.waybill)}_${crypto.randomBytes(4).toString('hex')}.pdf`;
        await fs.promises.writeFile(path.join(DIR, file), data, { mode: 0o640 });
        const [[old]] = await db.query('SELECT file FROM waybill_labels WHERE waybill_no=?', [it.waybill]);
        await db.query(`INSERT INTO waybill_labels (box_no, waybill_no, file, template_id, upload_id, created_by) VALUES (?,?,?,?,?,?)
          ON DUPLICATE KEY UPDATE box_no=VALUES(box_no), file=VALUES(file), template_id=VALUES(template_id), upload_id=VALUES(upload_id), created_by=VALUES(created_by),
            sheet_state='pending', sheet_note=NULL, created_at=NOW()`, [it.box, it.waybill, file, it.template || 0, uploadId, userId]);
        if (old) await unlink(old.file);
        files.push([file, orients.get(it.template) || 'auto']);
      }
    } finally { pdf.loadingTask.destroy().catch(() => {}); makeLater(files); }
    return items.length;
  }

  async function clean() {
    if (!DAYS) return;
    try {
      const [old] = await db.query('SELECT id, file FROM waybill_labels WHERE created_at < NOW() - INTERVAL ? DAY LIMIT 5000', [DAYS]);
      for (const l of old) { await unlink(l.file); await db.query('DELETE FROM waybill_labels WHERE id=?', [l.id]); }
      if (old.length) console.log(`waybill labels: ${old.length} older than ${DAYS} days deleted`);
    } catch (e) { console.error('waybill labels clean', e.message); }
  }
  setTimeout(clean, 90 * 1000).unref();
  setInterval(clean, 6 * 3600 * 1000).unref();

  /**
   * For Ref Check: the labels of these Waybill No. in this box (to print), and whether a PDF of the box or of one of the
   * numbers says something else than the data (never offered for printing).
   */
  async function forCheck(box, waybills) {
    try {
      const [rows] = await db.query('SELECT id, box_no, waybill_no FROM waybill_labels WHERE box_no IN (?) OR waybill_no IN (?) ORDER BY waybill_no', [barcode.boxForms([box]), waybills]);
      const has = new Set(waybills.map((w) => w.toUpperCase()));
      const fits = (l) => barcode.boxKey(l.box_no) === barcode.boxKey(box) && has.has(l.waybill_no.toUpperCase());
      return { labels: rows.filter(fits), wrong: rows.filter((l) => !fits(l)) };
    } catch (e) { console.error('labels', e.message); return { labels: [], wrong: [] }; }
  }

  app.get('/data/waybill/labels', auth, async (req, res, next) => {
    try {
      const q = barcode.waybill(req.query.q); const state = STATES[req.query.state] ? req.query.state : '';
      const where = []; const args = [];
      if (q) { where.push("(box_no LIKE ? OR waybill_no LIKE ? OR box_no IN (?))"); args.push(`%${q}%`, `%${q}%`, barcode.boxForms([q])); }
      if (state) { where.push('sheet_state=?'); args.push(state); }
      const sql = where.length ? 'WHERE ' + where.join(' AND ') : '';
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const [[{ total }]] = await db.query(`SELECT COUNT(*) total FROM waybill_labels ${sql}`, args);
      const [rows] = await db.query(`SELECT * FROM waybill_labels ${sql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, [...args, PER_PAGE, (page - 1) * PER_PAGE]);
      res.render('waybill_labels', { rows, total, page, pages: Math.max(1, Math.ceil(total / PER_PAGE)), q, state, STATES, days: DAYS });
    } catch (e) { next(e); }
  });

  const load = async (id) => {
    const [[l]] = await db.query('SELECT * FROM waybill_labels WHERE id=?', [id]);
    if (!l) return null;
    try { return { ...l, data: await fs.promises.readFile(path.join(DIR, path.basename(l.file))) }; } catch (e) { console.error('label file', e.message); return null; }
  };
  app.get('/waybill/label/:id(\\d+).pdf', auth, async (req, res, next) => {
    try {
      const l = await load(req.params.id);
      if (!l) return res.status(404).send(req.t('ไม่พบไฟล์ใบปะหน้านี้'));
      res.set({ 'Content-Type': 'application/pdf', 'Cache-Control': 'private, no-store', 'Content-Disposition': `inline; filename="${safe(l.box_no)}_${safe(l.waybill_no)}.pdf"` }).end(l.data);
    } catch (e) { next(e); }
  });
  app.get('/waybill/label/:id(\\d+).png', auth, async (req, res, next) => {
    try {
      const l = await load(req.params.id);
      if (!l) return res.status(404).send(req.t('ไม่พบไฟล์ใบปะหน้านี้'));
      const s = tspl.settings(req.query);
      const orient = await orientOf(l);
      const data = tspl.isStored(s) ? await png(l.file, orient) : await tspl.writePng(await render(l.file, s, orient));
      if (req.query.print) log(req, 'label_print', { box: l.box_no, wb: l.waybill_no }); // printed through the computer's own printer
      res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store', 'Content-Disposition': `inline; filename="${safe(l.box_no)}_${safe(l.waybill_no)}.png"` }).end(data);
    } catch (e) { next(e); }
  });
  // the bytes to send to the printer
  const sendJob = (res, buf) => res.set({ 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, no-store' }).end(buf);
  app.get('/waybill/label/test.tspl', auth, (req, res) => sendJob(res, tspl.testJob(tspl.settings(req.query))));
  app.get('/waybill/label/:id(\\d+).tspl', auth, async (req, res) => {
    try {
      const l = await load(req.params.id);
      if (!l) return res.status(404).json({ error: req.t('ไม่พบไฟล์ใบปะหน้านี้') });
      const s = tspl.settings(req.query);
      const orient = await orientOf(l);
      const job = tspl.bitmapJob(tspl.isStored(s) ? await tspl.readPng(await png(l.file, orient)) : await render(l.file, s, orient), s);
      log(req, 'label_print', { box: l.box_no, wb: l.waybill_no });
      sendJob(res, job);
    } catch (e) { console.error('label print', e.message); res.status(500).json({ error: e.message }); }
  });

  // the printer and print settings of a user, the same on every computer (users.printer). A browser neither shows nor takes a MAC
  // address, so a BLE printer is known by its Bluetooth name
  const PRINTER_SET = { ...tspl.SETTINGS, ble: [8, 1, 20], spp: [10, 1, 100], off: [0, 0, 600] };
  app.post('/printer/profile', auth, express.json({ limit: '2kb' }), async (req, res) => {
    try {
      const b = req.body || {}; const set = {};
      for (const [k, [def, min, max]] of Object.entries(PRINTER_SET)) { const v = parseFloat(b.set?.[k]); set[k] = String(Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : def); }
      const p = { kind: ['spp', 'ble', 'usb', 'sys'].includes(b.kind) ? b.kind : 'spp', name: String(b.name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64), set, at: Date.now() };
      await db.query('UPDATE users SET printer=? WHERE id=?', [JSON.stringify(p), req.user.id]);
      log(req, 'printer_save', { kind: p.kind, name: p.name });
      res.json(p);
    } catch (e) { console.error('printer profile', e.message); res.status(500).json({ error: e.message }); }
  });

  // the program for Windows that passes label jobs to a printer unchanged; it only answers pages of this site
  app.get('/printer/packing-print.cmd', auth, async (req, res, next) => {
    try {
      const origin = new URL(process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).origin;
      const text = (await fs.promises.readFile(path.join(__dirname, 'packing-print.cmd'), 'latin1')).replace(/__ORIGIN__/g, () => origin).replace(/\r?\n/g, '\r\n');
      res.set({ 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, no-store', 'Content-Disposition': 'attachment; filename="packing-print.cmd"' }).end(text, 'latin1');
    } catch (e) { next(e); }
  });

  return { save, forCheck };
};
