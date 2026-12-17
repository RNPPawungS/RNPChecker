// "3. บันทึก Dimension" (Checker tab on the web, tab 3 of the Android app) and the "ชั่งน้ำหนัก" tab of Manage Data.
//
// A save (POST /api/dimension: box_no, weight kg, length / width / height cm, photo) is written to the dimensions table at
// once and answered, so the next box can be scanned right away. The photo waits on the server (DIMENSION_PHOTO_DIR) and is
// uploaded to Google Drive in the background (drive.js), named YYYYMMDD_<box>.jpg (date of the save, CHECK_TZ), then its
// share link goes to img_url and the file on the server is deleted. The web page and the app ask GET /api/dimension/status
// to show "upload done" and to delete their own copy. A failed upload is tried again later (30 s, 1, 2, 4 ... up to 30 min).
// The same Box No. saved again overwrites the row (and the old photo in Drive is deleted once the new one is up).
const fs = require('fs');
const path = require('path');
const express = require('express');
const multer = require('multer');
const ExcelJS = require('exceljs');
const barcode = require('./barcode');
const drive = require('./drive');
const { stamp } = require('./sheet');
const { toDate } = require('./parse');

const DIR = path.resolve(process.env.DIMENSION_PHOTO_DIR || path.join(__dirname, '..', 'dimension-photos'));
const PARALLEL = Math.max(1, Number(process.env.DIMENSION_UPLOADS) || 3);
const MAX = 100000; // kg / cm: anything above is a typing mistake

const num = (v) => { const n = parseFloat(String(v ?? '').replace(/,/g, '.').trim()); return Number.isFinite(n) && n > 0 && n < MAX ? Math.round(n * 100) / 100 : null; };
const fileBox = (box) => box.replace(/[^A-Za-z0-9._-]/g, '');
const driveName = (box, at = new Date()) => `${stamp(at).slice(0, 8)}_${fileBox(box) || 'BOX'}.jpg`;

module.exports = function dimension(app, { db, auth, log, dmy }) {
  fs.mkdirSync(DIR, { recursive: true });
  const up = multer({
    storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 },
    fileFilter: (_r, f, cb) => cb(null, /^image\//.test(f.mimetype) || /\.(jpe?g|png|webp|heic)$/i.test(f.originalname)),
  });

  // ---------- upload queue ----------
  const running = new Set();
  let timer = null;
  const later = (ms) => { clearTimeout(timer); timer = setTimeout(pump, ms); };
  async function pump() {
    if (!drive.enabled()) return later(60000);
    try {
      const [[q]] = await db.query(`SELECT COALESCE(SUM(upload_status='pending'),0) AS pending, COALESCE(SUM(upload_status='error'),0) AS failed
        FROM dimensions WHERE photo_file IS NOT NULL`);
      drive.setQueue({ pending: Number(q.pending), failed: Number(q.failed), running: running.size }); // header status
      const free = PARALLEL - running.size;
      if (free > 0) {
        const [rows] = await db.query(`SELECT id, box_no, rev, photo_file, img_name, drive_file_id, upload_tries FROM dimensions
          WHERE photo_file IS NOT NULL AND (upload_status='pending' OR (upload_status='error' AND (next_try_at IS NULL OR next_try_at<=NOW())))
          ${running.size ? 'AND id NOT IN (?)' : ''} ORDER BY updated_at LIMIT ?`, running.size ? [[...running], free] : [free]);
        rows.forEach(send);
      }
    } catch (e) { console.error('dimension queue', e.message); }
    later(30000);
  }
  async function send(r) {
    running.add(r.id);
    drive.setQueue({ running: running.size });
    const file = path.join(DIR, r.photo_file);
    try {
      const buf = await fs.promises.readFile(file);
      const f = await drive.upload(r.img_name || driveName(r.box_no), buf);
      // saved again meanwhile (rev moved on): this photo is old, take it out of Drive again
      const [res] = await db.query(`UPDATE dimensions SET img_url=?, drive_file_id=?, photo_file=NULL, upload_status='done', upload_error=NULL,
        upload_tries=0, next_try_at=NULL, uploaded_at=NOW(), updated_at=updated_at WHERE id=? AND rev=?`, [f.url, f.id, r.id, r.rev]);
      if (!res.affectedRows) await drive.remove(f.id);
      else if (r.drive_file_id && r.drive_file_id !== f.id) await drive.remove(r.drive_file_id); // the overwritten photo
      await fs.promises.unlink(file).catch(() => {});
    } catch (e) {
      if (e.code === 'ENOENT') {
        await db.query("UPDATE dimensions SET upload_status='error', upload_error=?, photo_file=NULL, updated_at=updated_at WHERE id=? AND rev=?",
          ['ไม่พบไฟล์รูปบน server', r.id, r.rev]);
      } else {
        const wait = Math.min(1800, 30 * 2 ** Math.min(r.upload_tries, 6));
        await db.query(`UPDATE dimensions SET upload_status='error', upload_error=?, upload_tries=upload_tries+1,
          next_try_at=NOW() + INTERVAL ? SECOND, updated_at=updated_at WHERE id=? AND rev=?`, [String(e.message).slice(0, 500), wait, r.id, r.rev]).catch(() => {});
      }
      console.error('dimension upload', r.box_no, e.message);
    } finally {
      running.delete(r.id);
      drive.setQueue({ running: running.size });
      later(200);
    }
  }
  setTimeout(pump, 3000);

  // ---------- save (web + Android app) ----------
  app.post('/api/dimension', auth, (req, res, next) => up.single('photo')(req, res, (e) => {
    if (e) return res.status(400).json({ error: e.code === 'LIMIT_FILE_SIZE' ? 'รูปใหญ่เกิน 15 MB' : e.message });
    next();
  }), async (req, res) => {
    const box = barcode.clean(req.body.box_no);
    const v = ['weight', 'length', 'width', 'height'].map((k) => num(req.body[k]));
    if (!box) return res.status(400).json({ error: 'กรุณากรอก Box No' });
    const miss = v.findIndex((n) => n == null);
    if (miss >= 0) return res.status(400).json({ error: `กรุณากรอก ${['Weight', 'Length', 'Width', 'Height'][miss]} เป็นตัวเลขมากกว่า 0` });
    if (!req.file) return res.status(400).json({ error: 'กรุณาถ่ายรูปกล่อง' });
    const source = req.body.source === 'android' || /^Bearer /.test(req.get('Authorization') || '') ? 'android' : 'web';
    const name = driveName(box);
    const [[old]] = await db.query('SELECT id, rev, photo_file FROM dimensions WHERE box_no=?', [box]);
    const rev = old ? old.rev + 1 : 1;
    const local = `${Date.now().toString(36)}_${fileBox(box).slice(0, 80)}_${rev}.jpg`;
    await fs.promises.writeFile(path.join(DIR, local), req.file.buffer);
    let id;
    if (old) {
      await db.query(`UPDATE dimensions SET weight=?, length=?, width=?, height=?, img_name=?, photo_file=?, rev=?, upload_status='pending',
        upload_error=NULL, upload_tries=0, next_try_at=NULL, source=?, updated_by=? WHERE id=?`, [...v, name, local, rev, source, req.user.id, old.id]);
      id = old.id;
      if (old.photo_file) fs.promises.unlink(path.join(DIR, old.photo_file)).catch(() => {}); // an older photo not uploaded yet
    } else {
      const [r] = await db.query(`INSERT INTO dimensions (box_no, weight, length, width, height, img_name, photo_file, rev, source, created_by, updated_by)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [box, ...v, name, local, rev, source, req.user.id, req.user.id]);
      id = r.insertId;
    }
    log(req, 'dim_save', { box, w: v[0], l: v[1], wd: v[2], h: v[3], over: old ? 1 : undefined, app: source === 'android' ? 1 : undefined });
    later(50);
    res.json({ id, rev, box_no: box, img_name: name, overwritten: !!old, status: 'pending' });
  });

  // upload state of the saves still waiting on this screen / handheld: ?ids=12:3,15:1 (id:rev)
  app.get('/api/dimension/status', auth, async (req, res) => {
    const want = String(req.query.ids || '').split(',').map((s) => s.split(':').map(Number)).filter(([i]) => i > 0).slice(0, 200);
    if (!want.length) return res.json({ items: [] });
    const [rows] = await db.query('SELECT id, box_no, rev, upload_status, upload_error, img_url, img_name FROM dimensions WHERE id IN (?)', [want.map(([i]) => i)]);
    const by = new Map(rows.map((r) => [r.id, r]));
    res.set('Cache-Control', 'no-store').json({
      drive: drive.enabled(),
      items: want.map(([i, rev]) => {
        const r = by.get(i);
        if (!r) return { id: i, rev, status: 'gone' };
        // saved again since (by anyone): this save is replaced, nothing more to wait for
        if (rev && r.rev !== rev) return { id: i, rev, box_no: r.box_no, status: 'replaced' };
        return { id: i, rev, box_no: r.box_no, status: r.upload_status, error: r.upload_error, img_url: r.img_url, img_name: r.img_name };
      }),
    });
  });

  // is this box saved already? (the form warns that saving overwrites it)
  app.get('/api/dimension/check', auth, async (req, res) => {
    const box = barcode.clean(req.query.box);
    const [[r]] = box ? await db.query('SELECT id, weight, length, width, height, updated_at FROM dimensions WHERE box_no=?', [box]) : [[null]];
    res.set('Cache-Control', 'no-store').json({ box_no: box, exists: !!r, row: r || null });
  });

  // today's saves for the Checker tab / the app list (newest first)
  app.get('/api/dimension/today', auth, async (req, res) => {
    const all = req.query.all === '1';
    const [rows] = await db.query(`SELECT d.id, d.box_no, d.weight, d.length, d.width, d.height, d.img_url, d.img_name, d.rev, d.upload_status, d.upload_error,
      d.source, d.updated_at, u.email FROM dimensions d LEFT JOIN users u ON u.id=d.updated_by
      WHERE d.updated_at >= CURDATE() ${all ? '' : 'AND d.updated_by=?'} ORDER BY d.updated_at DESC, d.id DESC LIMIT 200`, all ? [] : [req.user.id]);
    res.set('Cache-Control', 'no-store').json({ rows });
  });

  // photo still on the server (not uploaded yet): for the thumbnail on the data page
  app.get('/dimension/photo/:id(\\d+)', auth, async (req, res) => {
    const [[r]] = await db.query('SELECT photo_file, drive_file_id FROM dimensions WHERE id=?', [req.params.id]);
    if (r?.photo_file) return res.sendFile(path.join(DIR, r.photo_file), (e) => e && !res.headersSent && res.sendStatus(404));
    if (r?.drive_file_id) return res.redirect(`https://drive.google.com/thumbnail?id=${encodeURIComponent(r.drive_file_id)}&sz=w200`);
    res.sendStatus(404);
  });

  // ---------- Manage Data › ชั่งน้ำหนัก ----------
  function filters(q) {
    const where = []; const args = [];
    const s = barcode.clean(q.q);
    if (s) { where.push('d.box_no LIKE ?'); args.push(`%${s}%`); }
    const from = toDate(q.from); const to = toDate(q.to);
    if (from) { where.push('d.updated_at >= ?'); args.push(from); }
    if (to) { where.push('d.updated_at < ? + INTERVAL 1 DAY'); args.push(to); }
    if (['pending', 'done', 'error'].includes(q.st)) { where.push('d.upload_status=?'); args.push(q.st); }
    return { sql: where.length ? 'WHERE ' + where.join(' AND ') : '', args };
  }
  app.get('/data/dimension', auth, async (req, res) => {
    const per = 50;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const f = filters(req.query);
    const [[{ total }]] = await db.query(`SELECT COUNT(*) total FROM dimensions d ${f.sql}`, f.args);
    const [rows] = await db.query(`SELECT d.*, u.email updated_email FROM dimensions d LEFT JOIN users u ON u.id=COALESCE(d.updated_by,d.created_by)
      ${f.sql} ORDER BY d.updated_at DESC, d.id DESC LIMIT ? OFFSET ?`, [...f.args, per, (page - 1) * per]);
    const [[q]] = await db.query("SELECT SUM(upload_status='pending') pending, SUM(upload_status='error') error FROM dimensions");
    res.render('data_dimension', { rows, total, page, pages: Math.max(1, Math.ceil(total / per)), q: req.query, queue: q, driveOn: drive.enabled() });
  });

  app.get('/data/dimension/export', auth, async (req, res) => {
    const f = filters(req.query);
    const [rows] = await db.query(`SELECT d.box_no, d.weight, d.length, d.width, d.height, d.img_url, d.img_name, d.updated_at, u.email
      FROM dimensions d LEFT JOIN users u ON u.id=COALESCE(d.updated_by,d.created_by) ${f.sql} ORDER BY d.updated_at DESC, d.id DESC`, f.args);
    log(req, 'dim_export', { n: rows.length, q: String(req.query.q || '').trim().slice(0, 64) || undefined, from: req.query.from || undefined, to: req.query.to || undefined });
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Dimension');
    ws.columns = [
      { header: 'Box No', key: 'box_no', width: 22 }, { header: 'Weight (kg)', key: 'weight', width: 13, style: { numFmt: '0.00' } },
      { header: 'Length (cm)', key: 'length', width: 13, style: { numFmt: '0.00' } }, { header: 'Width (cm)', key: 'width', width: 13, style: { numFmt: '0.00' } },
      { header: 'Height (cm)', key: 'height', width: 13, style: { numFmt: '0.00' } }, { header: 'img_url', key: 'img_url', width: 60 },
      { header: 'File', key: 'img_name', width: 28 }, { header: 'Updated', key: 'updated_at', width: 20, style: { numFmt: 'dd/mm/yyyy hh:mm:ss' } },
      { header: 'By', key: 'email', width: 28 },
    ];
    ws.getRow(1).font = { bold: true };
    ws.addRows(rows.map((r) => ({ ...r, updated_at: r.updated_at ? new Date(String(r.updated_at).replace(' ', 'T') + 'Z') : null })));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="dimension-export.xlsx"');
    await wb.xlsx.write(res); res.end();
  });

  const back = (req, res) => {
    const ref = req.get('Referrer') || ''; const base = process.env.BASE_URL || '';
    const u = ref.startsWith(base) ? ref.slice(base.length) : '';
    res.redirect(u.startsWith('/data/dimension') ? u : '/data/dimension');
  };
  const flash = (req, type, msg) => { req.session.flash = { type, msg }; };

  app.post('/data/dimension', auth, express.urlencoded({ extended: false }), async (req, res) => {
    const id = Number(req.body.id);
    const box = barcode.clean(req.body.box_no);
    const v = ['weight', 'length', 'width', 'height'].map((k) => num(req.body[k]));
    if (!id || !box || v.some((n) => n == null)) { flash(req, 'error', req.t('กรอกข้อมูลให้ครบและถูกต้อง')); return back(req, res); }
    const [[old]] = await db.query('SELECT * FROM dimensions WHERE id=?', [id]);
    if (!old) { flash(req, 'error', req.t('ไม่พบข้อมูล')); return back(req, res); }
    try {
      await db.query('UPDATE dimensions SET box_no=?, weight=?, length=?, width=?, height=?, updated_by=? WHERE id=?', [box, ...v, req.user.id, id]);
    } catch (e) {
      flash(req, 'error', e.code === 'ER_DUP_ENTRY' ? req.t('Box No {box} มีอยู่แล้ว', { box }) : e.message); return back(req, res);
    }
    const f2 = (n) => Number(n).toFixed(2);
    const changes = [['Box No', old.box_no, box], ['Weight', f2(old.weight), f2(v[0])], ['Length', f2(old.length), f2(v[1])], ['Width', f2(old.width), f2(v[2])], ['Height', f2(old.height), f2(v[3])]]
      .filter(([, a, b]) => a !== b).map(([k, a, b]) => `${k} ${a} → ${b}`);
    log(req, 'dim_edit', { box: old.box_no, changes });
    flash(req, 'ok', req.t('แก้ไข {box} แล้ว', { box }));
    back(req, res);
  });

  app.post('/data/dimension/delete', auth, express.urlencoded({ extended: false }), async (req, res) => {
    const ids = [].concat(req.body.id || []).map(Number).filter(Boolean);
    if (ids.length) {
      const [gone] = await db.query('SELECT id, box_no, photo_file, drive_file_id FROM dimensions WHERE id IN (?)', [ids]);
      const [r] = await db.query('DELETE FROM dimensions WHERE id IN (?)', [ids]);
      // the photos go too: from the server (not uploaded yet) and from Google Drive
      const left = [];
      for (const g of gone) {
        if (g.photo_file) await fs.promises.unlink(path.join(DIR, g.photo_file)).catch(() => {});
        if (g.drive_file_id && !(await drive.remove(g.drive_file_id))) left.push(g.box_no);
      }
      flash(req, left.length ? 'error' : 'ok', req.t('ลบ {n} รายการแล้ว', { n: r.affectedRows })
        + (left.length ? ' · ' + req.t('ลบรูปใน Google Drive ไม่ได้: {boxes} (ตรวจสิทธิ์ของ service account ใน Shared Drive)', { boxes: left.join(', ') }) : ''));
      if (r.affectedRows) log(req, 'dim_delete', { n: r.affectedRows, boxes: gone.slice(0, 20).map((g) => g.box_no), photos_left: left.length ? left.slice(0, 20) : undefined });
    }
    back(req, res);
  });

  // retry now (admin or anyone): the rows with an upload error
  app.post('/data/dimension/retry', auth, async (req, res) => {
    await db.query("UPDATE dimensions SET next_try_at=NULL, updated_at=updated_at WHERE upload_status='error' AND photo_file IS NOT NULL");
    later(50);
    back(req, res);
  });
};
module.exports.driveName = driveName;
