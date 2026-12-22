// Labels split from an imported waybill PDF: one PDF file per label, named by its Box No. (table waybill_labels, migration 012).
// They are printed from Ref Check on the XP-420B (tspl.js, public/xp420b.js) and compared with the Google Sheet (sheet.js syncLabels).
// The files hold names and addresses: they are only served to signed-in users and deleted after WAYBILL_LABEL_DAYS days.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { openPdf } = require('./labelread');
const barcode = require('./barcode');
const tspl = require('./tspl');

const DIR = (process.env.WAYBILL_LABEL_DIR || path.join(__dirname, '..', 'waybill-labels')).trim();
const DAYS = Math.max(0, Number(process.env.WAYBILL_LABEL_DAYS ?? 90) || 0);
const PER_PAGE = 50;
const STATES = { pending: 'รอเทียบกับ Sheet', match: 'ตรงกับ Sheet', mismatch: 'ไม่ตรงกับ Sheet', missing: 'ไม่พบใน Sheet', noawb: 'ใน Sheet ยังไม่มี AWB' };
const safe = (s) => String(s).replace(/[^0-9A-Za-z._-]/g, '_').slice(0, 64);

module.exports = function labels(app, { db, auth, log }) {
  const unlink = (file) => fs.promises.unlink(path.join(DIR, path.basename(file))).catch((e) => { if (e.code !== 'ENOENT') console.error('label file', e.message); });

  /** Saves the pages of a PDF as single labels: items = [{ p, box, waybill }]. A label read again replaces the old one. */
  async function save(buffer, items, { uploadId, userId }) {
    if (!items.length) return 0;
    await fs.promises.mkdir(DIR, { recursive: true, mode: 0o750 });
    const pdf = await openPdf(buffer);
    try {
      for (const it of items) {
        const data = await pdf.extractPages([{ document: null, includePages: [it.p - 1] }]);
        const file = `${safe(it.box)}_${safe(it.waybill)}_${crypto.randomBytes(4).toString('hex')}.pdf`;
        await fs.promises.writeFile(path.join(DIR, file), data, { mode: 0o640 });
        const [[old]] = await db.query('SELECT file FROM waybill_labels WHERE waybill_no=?', [it.waybill]);
        await db.query(`INSERT INTO waybill_labels (box_no, waybill_no, file, upload_id, created_by) VALUES (?,?,?,?,?)
          ON DUPLICATE KEY UPDATE box_no=VALUES(box_no), file=VALUES(file), upload_id=VALUES(upload_id), created_by=VALUES(created_by),
            sheet_state='pending', sheet_note=NULL, created_at=NOW()`, [it.box, it.waybill, file, uploadId, userId]);
        if (old) await unlink(old.file);
      }
    } finally { pdf.loadingTask.destroy().catch(() => {}); }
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
  // the bytes to send to the printer
  const sendJob = (res, buf) => res.set({ 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, no-store' }).end(buf);
  app.get('/waybill/label/test.tspl', auth, (req, res) => sendJob(res, tspl.testJob(tspl.settings(req.query))));
  app.get('/waybill/label/:id(\\d+).tspl', auth, async (req, res) => {
    let pdf = null;
    try {
      const l = await load(req.params.id);
      if (!l) return res.status(404).json({ error: req.t('ไม่พบไฟล์ใบปะหน้านี้') });
      pdf = await openPdf(l.data);
      const job = await tspl.labelJob(await pdf.getPage(1), tspl.settings(req.query));
      log(req, 'label_print', { box: l.box_no, wb: l.waybill_no });
      sendJob(res, job);
    } catch (e) { console.error('label print', e.message); res.status(500).json({ error: e.message }); } finally { if (pdf) pdf.loadingTask.destroy().catch(() => {}); }
  });

  return { save, forCheck };
};
