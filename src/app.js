require('dotenv').config();
const path = require('path');
const express = require('express');
const session = require('express-session');
const MySQLStore = require('express-mysql-session')(session);
const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const multer = require('multer');
const ExcelJS = require('exceljs');
const db = require('./db');
const appAuth = require('./appauth');
const drive = require('./drive'); // "Google Drive API Status" in the header (photos of บันทึก Dimension)
const checker = require('./checker');
const barcode = require('./barcode');
const i18n = require('./i18n');
const activity = require('./activity');
const { readRows, buildTemplate, toDate } = require('./parse');
const { CONNECTOR_EMAIL } = require('./sheet');

const app = express();
app.set('trust proxy', 1);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.locals.icon = require('./icons');
app.locals.flag = i18n.FLAG;
app.use('/static', express.static(path.join(__dirname, '..', 'public')));
app.use('/vendor/font', express.static(path.join(__dirname, '..', 'node_modules', '@fontsource', 'ibm-plex-sans-thai'), { maxAge: '30d' }));
app.use('/vendor/flatpickr', express.static(path.join(path.dirname(require.resolve('flatpickr')), '..', 'dist')));
app.use(express.urlencoded({ extended: false }));
app.use(i18n.middleware); // TH (default) / EN from the "lang" cookie -> req.t, res.locals.t
i18n.route(app);

const secure = (process.env.BASE_URL || '').startsWith('https');
app.use(session({
  store: new MySQLStore({}, db),
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure, maxAge: 7 * 24 * 3600 * 1000 },
}));
app.use(passport.initialize());
app.use(passport.session());
const appStatus = require('./appstatus')(db); // "Android API Status" in the header
app.use(appStatus.track);
app.use(appAuth.bearer(db)); // Android Checker app (Authorization: Bearer)

const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const REQUIRE_APPROVAL = process.env.REQUIRE_APPROVAL !== 'false';

passport.use(new GoogleStrategy({
  clientID: process.env.GOOGLE_CLIENT_ID,
  clientSecret: process.env.GOOGLE_CLIENT_SECRET,
  callbackURL: `${process.env.BASE_URL}/auth/google/callback`,
}, async (_a, _r, profile, done) => {
  try {
    const email = (profile.emails?.[0]?.value || '').toLowerCase();
    const verified = profile.emails?.[0]?.verified !== false;
    const picture = profile.photos?.[0]?.value || null;
    const [[existing]] = await db.query('SELECT * FROM users WHERE google_id=?', [profile.id]);
    if (existing) {
      if (existing.deleted_at) {
        // a deleted user who signs in again asks for access like a new user (same row, so their history stays theirs)
        const ok = ADMIN_EMAILS.includes(email) || !REQUIRE_APPROVAL;
        await db.query('UPDATE users SET deleted_at=NULL, role=?, status=? WHERE id=?', [ADMIN_EMAILS.includes(email) ? 'admin' : 'user', ok ? 'active' : 'pending', existing.id]);
      }
      await db.query('UPDATE users SET email=?, name=?, picture=?, last_login_at=NOW() WHERE id=?', [email, profile.displayName, picture, existing.id]);
      return done(null, existing.id);
    }
    // added by an admin with this email: the first Google sign-in with it takes over that row (already approved)
    const [[added]] = email && verified
      ? await db.query('SELECT id FROM users WHERE google_id IS NULL AND email=? AND deleted_at IS NULL ORDER BY id LIMIT 1', [email]) : [[null]];
    if (added) {
      await db.query('UPDATE users SET google_id=?, name=?, picture=?, last_login_at=NOW() WHERE id=?', [profile.id, profile.displayName, picture, added.id]);
      return done(null, added.id);
    }
    const [[{ n }]] = await db.query('SELECT COUNT(*) n FROM users WHERE email<>?', [CONNECTOR_EMAIL]); // the Google Sheet connector is not a person
    const isAdmin = n === 0 || ADMIN_EMAILS.includes(email);
    const status = isAdmin || !REQUIRE_APPROVAL ? 'active' : 'pending';
    const [r] = await db.query('INSERT INTO users (google_id,email,name,picture,role,status,last_login_at) VALUES (?,?,?,?,?,?,NOW())',
      [profile.id, email, profile.displayName, picture, isAdmin ? 'admin' : 'user', status]);
    done(null, r.insertId);
  } catch (e) { done(e); }
}));
passport.serializeUser((id, done) => done(null, id));
passport.deserializeUser(async (id, done) => {
  try {
    const [[u]] = await db.query('SELECT * FROM users WHERE id=? AND deleted_at IS NULL', [id]);
    done(null, u || false); // a deleted user is signed out
  } catch (e) { done(e); }
});

// flash + locals
app.use((req, res, next) => {
  res.locals.user = req.user;
  res.locals.path = req.path;
  res.locals.dmy = dmy;
  // live API status in the header (_head.ejs), refreshed from /api/live/status; `sheet` is set up below
  res.locals.liveStatus = () => liveStatus(req);
  res.locals.flash = req.session?.flash;
  if (req.session) delete req.session.flash;
  next();
});
const back = (req, res) => {
  const ref = req.get('Referrer') || '';
  const u = ref.startsWith(process.env.BASE_URL || '') ? ref.slice((process.env.BASE_URL || '').length) : '';
  res.redirect(u.startsWith('/data') ? u : '/data');
};
function dmy(v) {
  if (!v) return '';
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})(.*)$/);
  return m ? `${m[3]}/${m[2]}/${m[1]}${m[4]}` : String(v);
}
const flash = (req, type, msg) => { req.session.flash = { type, msg }; };

const auth = (req, res, next) => {
  if (!req.user) return res.redirect('/login');
  if (req.user.status !== 'active') return res.render('pending');
  next();
};
const admin = (req, res, next) => (req.user?.role === 'admin' ? next() : res.status(403).send('Forbidden'));
const { log } = activity(app, { db, auth, admin, dmy }); // admin menu "ประวัติการใช้งาน" (/activity)

// ---------- auth ----------
app.get('/login', (req, res) => (req.user ? res.redirect('/') : res.render('login')));
app.get('/auth/google', passport.authenticate('google', { scope: ['profile', 'email'], prompt: 'select_account' }));
app.get('/auth/google/callback', passport.authenticate('google', { failureRedirect: '/login', keepSessionInfo: true }), (req, res) => {
  log(req, 'login', req.session.returnTo === '/app/login' ? { app: 1 } : null);
  const to = req.session.returnTo === '/app/login' ? '/app/login' : '/';
  delete req.session.returnTo;
  res.redirect(to);
});
app.post('/logout', (req, res, next) => {
  if (req.user) log(req, 'logout');
  req.logout((e) => (e ? next(e) : res.redirect('/login')));
});

// ---------- home / menu ----------
app.get('/', auth, async (req, res) => {
  const [[s]] = await db.query(`SELECT COUNT(*) total, COUNT(DISTINCT box_no) boxes,
    SUM(operation_date=CURDATE()) today, MAX(operation_date) last_date FROM packings`);
  res.render('home', { s });
});

// ---------- data ----------
function filters(q) {
  const where = []; const args = [];
  const s = barcode.waybill(q.q); // a scanned ^D3867497060D^ searches 3867497060
  if (s) { where.push('(box_no LIKE ? OR waybill_no LIKE ?)'); args.push(`%${s}%`, `%${s}%`); }
  const from = toDate(q.from); const to = toDate(q.to);
  if (from) { where.push('operation_date >= ?'); args.push(from); }
  if (to) { where.push('operation_date <= ?'); args.push(to); }
  return { sql: where.length ? 'WHERE ' + where.join(' AND ') : '', args };
}

app.get('/data', auth, async (req, res) => {
  // newest change on top: updated_at moves on every add, edit and import that changes a row (idx_updated, migrate-009)
  const per = 50;
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const f = filters(req.query);
  const [[{ total }]] = await db.query(`SELECT COUNT(*) total FROM packings ${f.sql}`, f.args);
  const [rows] = await db.query(`SELECT p.*, u.email updated_email FROM packings p LEFT JOIN users u ON u.id=COALESCE(p.updated_by,p.created_by)
    ${f.sql.replace(/(box_no|waybill_no|operation_date)/g, 'p.$1')} ORDER BY p.updated_at DESC, p.id DESC LIMIT ? OFFSET ?`,
    [...f.args, per, (page - 1) * per]);
  const all = f.sql ? (await db.query('SELECT COUNT(*) n FROM packings'))[0][0].n : total; // for the "export everything?" warning
  res.render('data', { rows, total, all, page, pages: Math.max(1, Math.ceil(total / per)), q: req.query });
});

app.get('/data/export', auth, async (req, res) => {
  const f = filters(req.query);
  const [rows] = await db.query(`SELECT box_no, waybill_no, operation_date FROM packings ${f.sql} ORDER BY operation_date DESC, box_no, waybill_no`, f.args);
  const scope = { q: String(req.query.q || '').trim().slice(0, 64), from: toDate(req.query.from) ? req.query.from : '', to: toDate(req.query.to) ? req.query.to : '' };
  log(req, 'export', { n: rows.length, ...Object.fromEntries(Object.entries(scope).filter(([, v]) => v)) });
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Packing');
  ws.columns = [{ header: 'Box No.', key: 'box_no', width: 20 }, { header: 'Waybill No.', key: 'waybill_no', width: 25 }, { header: 'Operation Date', key: 'operation_date', width: 18, style: { numFmt: 'dd/mm/yyyy' } }];
  ws.getRow(1).font = { bold: true };
  ws.addRows(rows.map((r) => ({ ...r, operation_date: new Date(r.operation_date + 'T00:00:00Z') })));
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="packing-export.xlsx"`);
  await wb.xlsx.write(res); res.end();
});

app.post('/data', auth, async (req, res) => {
  // scanned into the form: drop *, ^, Codabar letters and the like (barcode.js)
  const box = barcode.clean(req.body.box_no); const wb = barcode.waybill(req.body.waybill_no); const d = toDate(req.body.operation_date);
  if (!box || !wb || !d) { flash(req, 'error', req.t('กรอกข้อมูลให้ครบและถูกต้อง')); return back(req, res); }
  try {
    if (req.body.id) {
      const [[old]] = await db.query('SELECT box_no, waybill_no, operation_date FROM packings WHERE id=?', [req.body.id]);
      await db.query('UPDATE packings SET box_no=?, waybill_no=?, operation_date=?, updated_by=? WHERE id=?', [box, wb, d, req.user.id, req.body.id]);
      flash(req, 'ok', req.t('แก้ไข {wb} แล้ว', { wb }));
      if (old) {
        const changes = [['Box No.', old.box_no, box], ['Waybill No.', old.waybill_no, wb], ['Operation Date', dmy(old.operation_date), dmy(d)]]
          .filter(([, a, b]) => a !== b).map(([k, a, b]) => `${k} ${a} → ${b}`);
        log(req, 'data_edit', { wb: old.waybill_no, changes });
      }
    } else {
      await db.query('INSERT INTO packings (box_no,waybill_no,operation_date,created_by) VALUES (?,?,?,?)', [box, wb, d, req.user.id]);
      flash(req, 'ok', req.t('เพิ่ม {wb} แล้ว', { wb }));
      log(req, 'data_add', { box, wb, date: dmy(d) });
    }
  } catch (e) {
    flash(req, 'error', e.code === 'ER_DUP_ENTRY' ? req.t('Waybill No. {wb} มีอยู่แล้ว', { wb }) : e.message);
  }
  back(req, res);
});

app.post('/data/delete', auth, async (req, res) => {
  const ids = [].concat(req.body.id || []).map(Number).filter(Boolean);
  if (ids.length) {
    const [gone] = await db.query('SELECT waybill_no FROM packings WHERE id IN (?) ORDER BY waybill_no LIMIT 20', [ids]);
    const [r] = await db.query('DELETE FROM packings WHERE id IN (?)', [ids]);
    flash(req, 'ok', req.t('ลบ {n} รายการแล้ว', { n: r.affectedRows }));
    if (r.affectedRows) log(req, 'data_delete', { n: r.affectedRows, wbs: gone.map((g) => g.waybill_no) });
  }
  back(req, res);
});

// ---------- upload ----------
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_r, f, cb) => cb(null, /\.(xlsx|csv)$/i.test(f.originalname)) });

app.get('/upload/template', auth, async (req, res) => {
  const buf = await buildTemplate(req.t);
  log(req, 'template');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="packing-template.xlsx"');
  res.send(Buffer.from(buf));
});

// Google Sheet connector (sheet.js): imports new rows of the DATA tab every minute, one import at a time with web uploads (lock.js)
const sheet = require('./sheet')({ db, log });
sheet.routes(app, { auth, admin, flash });
function liveStatus(req) {
  const tr = (x) => ({ ...x, error: x.error ? req.t(x.error) : null });
  return { sheet: tr(sheet.live()), android: tr(appStatus.live({ admin: req.user?.role === 'admin' })), drive: tr(drive.live()) };
}
app.get('/api/live/status', auth, (req, res) => res.set('Cache-Control', 'no-store').json(liveStatus(req)));
require('./imports')(app, { db, auth, upload, log, flash, sheet });
const labels = require('./labels')(app, { db, auth, log }); // single labels split from waybill PDFs: list, PDF, print on the XP-420B
checker(app, { db, auth, sheet, labels }); // OK checks are written back to the Google Sheet (flag_check / flag_ref / flag_cross / check_datetime)
appAuth.routes(app, { db, auth, log });
const waybill = require('./waybill')(app, { db, auth, admin, flash, log, labels, sheet }); // Manage Data › "Import Waybill (PDF)" and its label templates
require('./maintenance')(app, { db, auth, admin, flash, log, waybill }); // admin menu "Maintenance" (/maintenance)
require('./dimension')(app, { db, auth, log, dmy }); // Checker tab "3. บันทึก Dimension" + Manage Data tab "ชั่งน้ำหนัก" (photos to Google Drive)
require('./dimmap')(app, { db, auth, log }); // Manage Data › ชั่งน้ำหนัก › "Map ไฟล์ Dimension": fills Weight / Length / Width / Height into an uploaded Excel by Box No

// ---------- users (admin) ----------
app.get('/users', auth, admin, async (req, res) => {
  const [users] = await db.query('SELECT * FROM users WHERE deleted_at IS NULL ORDER BY status=\'pending\' DESC, id');
  res.render('users', { users });
});
// add a user by the email of their Google account: approved now, linked on their first Google sign-in
const EMAIL = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;
app.post('/users', auth, admin, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const role = req.body.role === 'admin' ? 'admin' : 'user';
  if (!EMAIL.test(email) || email.length > 255) { flash(req, 'error', req.t('กรุณากรอก email ให้ถูกต้อง')); return res.redirect('/users'); }
  const [[dup]] = await db.query('SELECT id FROM users WHERE email=? AND deleted_at IS NULL LIMIT 1', [email]);
  if (dup) { flash(req, 'error', req.t('มีผู้ใช้ {email} อยู่แล้ว', { email })); return res.redirect('/users'); }
  // the same person deleted before: bring their old row back so their history stays linked
  const [[old]] = await db.query('SELECT id FROM users WHERE email=? AND deleted_at IS NOT NULL ORDER BY id DESC LIMIT 1', [email]);
  if (old) await db.query("UPDATE users SET deleted_at=NULL, status='active', role=? WHERE id=?", [role, old.id]);
  else await db.query("INSERT INTO users (email, role, status) VALUES (?, ?, 'active')", [email, role]);
  log(req, 'user_add', { email, role });
  flash(req, 'ok', req.t('เพิ่ม {email} แล้ว เข้าสู่ระบบด้วย Google ได้ทันที', { email }));
  res.redirect('/users');
});
app.post('/users/:id(\\d+)', auth, admin, async (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) { flash(req, 'error', req.t('แก้ไขสิทธิ์ตัวเองไม่ได้')); return res.redirect('/users'); }
  const { status, role } = req.body;
  const [[u]] = await db.query('SELECT email, status, role FROM users WHERE id=? AND deleted_at IS NULL', [id]);
  if (['pending', 'active', 'disabled'].includes(status)) await db.query('UPDATE users SET status=? WHERE id=? AND deleted_at IS NULL', [status, id]);
  if (['admin', 'user'].includes(role)) await db.query('UPDATE users SET role=? WHERE id=? AND deleted_at IS NULL', [role, id]);
  const ch = {
    status: ['pending', 'active', 'disabled'].includes(status) && status !== u?.status ? status : undefined,
    role: ['admin', 'user'].includes(role) && role !== u?.role ? role : undefined,
  };
  if (u && (ch.status || ch.role)) log(req, 'user_update', { email: u.email, ...ch });
  flash(req, 'ok', req.t('บันทึกแล้ว'));
  res.redirect('/users');
});
// delete: a user who never signed in is removed; anyone else is hidden and blocked (web and Android app),
// but kept so the upload / check history still shows who did it
app.post('/users/:id(\\d+)/delete', auth, admin, async (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) { flash(req, 'error', req.t('ลบบัญชีตัวเองไม่ได้')); return res.redirect('/users'); }
  const [[u]] = await db.query('SELECT id, email, google_id FROM users WHERE id=? AND deleted_at IS NULL', [id]);
  if (!u) { flash(req, 'error', req.t('ไม่พบผู้ใช้นี้')); return res.redirect('/users'); }
  if (!u.google_id) await db.query('DELETE FROM users WHERE id=?', [id]);
  else await db.query("UPDATE users SET deleted_at=NOW(), status='disabled' WHERE id=?", [id]);
  log(req, 'user_delete', { email: u.email });
  flash(req, 'ok', req.t('ลบ {email} แล้ว', { email: u.email }));
  res.redirect('/users');
});

app.use((err, req, res, _next) => {
  console.error(err);
  res.status(500).send((req.t || i18n.T.th)('เกิดข้อผิดพลาด: ') + (err.message || err));
});

const port = Number(process.env.PORT || 3000);
app.listen(port, '127.0.0.1', () => { console.log(`packing listening on 127.0.0.1:${port}`); sheet.start(); });
