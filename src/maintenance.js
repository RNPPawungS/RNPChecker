// Maintenance (admin menu "Maintenance"): server disk space, memory, database size, and how long logs are kept.
// Logs = activity_logs (web actions) + check_logs (Checker checks), both shown on "ประวัติการใช้งาน".
// "Auto keep log": with a period chosen, logs older than it are deleted automatically every 6 hours;
// the "Purge" button deletes them now.
const fs = require('fs');
const os = require('os');

// period key -> [label (Thai source text for t()), SQL interval]
const KEEP = {
  '7d': ['7 วัน', 'INTERVAL 7 DAY'],
  '14d': ['14 วัน', 'INTERVAL 14 DAY'],
  '1m': ['1 เดือน', 'INTERVAL 1 MONTH'],
  '3m': ['3 เดือน', 'INTERVAL 3 MONTH'],
};
const LOGS = [['activity_logs', 'ประวัติการใช้งานบนเว็บ'], ['check_logs', 'ประวัติการตรวจ (Checker)']];
// only these people may change "Auto keep log" or purge; every other admin sees the page read only
// (.env LOG_SETTINGS_EMAILS=a@x,b@y to change)
const OWNERS = (process.env.LOG_SETTINGS_EMAILS || 'pawung.s@rnpexpress.co.th').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const canEdit = (user) => !!user && OWNERS.includes(String(user.email || '').toLowerCase());
const AUTO_EVERY = 6 * 3600 * 1000;
const BATCH = 5000; // rows per DELETE, so a big purge never locks the tables for long

/** Disk usage of the file system that holds `dir`, or null. */
function disk(dir) {
  try {
    const s = fs.statfsSync(dir);
    const total = s.blocks * s.bsize; const free = s.bavail * s.bsize; // free = what non-root can still use
    const used = total - s.bfree * s.bsize;
    // use% like df: used / (used + available), as the space kept for root is not usable by the app or MySQL
    return { dir, dev: fs.statSync(dir).dev, total, used, free, pct: used + free ? Math.round((used / (used + free)) * 1000) / 10 : 0 };
  } catch (e) { return null; }
}

/** RAM from /proc/meminfo (MemAvailable counts reclaimable cache as free); os.* elsewhere. */
function memory() {
  const m = {};
  try {
    fs.readFileSync('/proc/meminfo', 'utf8').split('\n').forEach((l) => {
      const x = /^(\w+):\s+(\d+) kB/.exec(l); if (x) m[x[1]] = Number(x[2]) * 1024;
    });
  } catch (e) { /* not Linux */ }
  const total = m.MemTotal || os.totalmem(); const avail = m.MemAvailable ?? os.freemem();
  return {
    total, used: total - avail, avail,
    swapTotal: m.SwapTotal || 0, swapUsed: (m.SwapTotal || 0) - (m.SwapFree || 0),
    app: process.memoryUsage().rss,
    load: os.loadavg(), cpus: os.cpus().length, uptime: os.uptime(), appUptime: process.uptime(),
  };
}

module.exports = function maintenance(app, { db, auth, admin, flash, log, waybill }) {
  const getKeep = async () => {
    try {
      const [[r]] = await db.query("SELECT v FROM app_settings WHERE k='log_keep'");
      return r && KEEP[r.v] ? r.v : 'off';
    } catch (e) { return 'off'; } // migration 007 not applied yet
  };

  /** Deletes logs older than the period, in batches. Returns { activity_logs: n, check_logs: n }. */
  async function purge(keep) {
    const out = {};
    for (const [table] of LOGS) {
      let n = 0; let r;
      do {
        [r] = await db.query(`DELETE FROM ${table} WHERE created_at < NOW() - ${KEEP[keep][1]} ORDER BY created_at LIMIT ${BATCH}`);
        n += r.affectedRows;
      } while (r.affectedRows === BATCH);
      out[table] = n;
    }
    return out;
  }

  // automatic purge: soon after start, then every 6 hours (only when a period is chosen)
  let running = false;
  async function auto() {
    if (running) return; running = true;
    try {
      const keep = await getKeep();
      if (keep === 'off') return;
      const r = await purge(keep);
      const n = r.activity_logs + r.check_logs;
      if (n) {
        console.log('log purge (auto)', keep, JSON.stringify(r));
        log({ ip: null }, 'log_purge', { keep, auto: 1, ...r }, null, null);
      }
    } catch (e) { console.error('log purge (auto)', e.message); } finally { running = false; }
  }
  setTimeout(auto, 60 * 1000).unref();
  setInterval(auto, AUTO_EVERY).unref();

  app.get('/maintenance', auth, admin, async (req, res, next) => {
    try {
      // disk: the app folder, and the database folder when it is on another file system
      const disks = [];
      const add = (d, label) => { if (d && !disks.some((x) => x.dev === d.dev)) disks.push({ ...d, label }); };
      add(disk('/'), 'ระบบ (/)');
      add(disk(process.cwd()), 'โปรแกรม');
      let datadir = null;
      try { [[{ datadir }]] = await db.query('SELECT @@datadir datadir'); } catch (e) { /* ignore */ }
      if (datadir) add(disk(datadir), 'ฐานข้อมูล');

      // database: total and per table (InnoDB sizes from information_schema are estimates)
      // MySQL 8 caches these numbers for 24 h by default: read them fresh on this one connection
      const conn = await db.getConnection();
      let tables;
      try {
        await conn.query('SET SESSION information_schema_stats_expiry = 0').catch(() => {}); // not on MariaDB
        [tables] = await conn.query(`SELECT table_name name, table_rows est, data_length data, index_length idx, data_free free
        FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY data_length + index_length DESC`);
      } finally { conn.release(); }
      const [[{ name: dbName, version }]] = await db.query('SELECT DATABASE() name, VERSION() version');
      const dbSize = tables.reduce((s, t) => s + Number(t.data) + Number(t.idx), 0);

      // logs: exact rows, oldest / newest, and how many each period would delete
      const keep = await getKeep();
      const logs = [];
      for (const [table, label] of LOGS) {
        const [[c]] = await db.query(`SELECT COUNT(*) n, MIN(created_at) oldest, MAX(created_at) newest,
          ${Object.entries(KEEP).map(([k, [, iv]]) => `SUM(created_at < NOW() - ${iv}) o_${k}`).join(', ')} FROM ${table}`);
        const t = tables.find((x) => x.name === table) || {};
        logs.push({ table, label, n: c.n, oldest: c.oldest, newest: c.newest, size: Number(t.data || 0) + Number(t.idx || 0),
          older: Object.fromEntries(Object.keys(KEEP).map((k) => [k, Number(c['o_' + k] || 0)])) });
      }
      let lastPurge = null;
      try {
        [[lastPurge]] = await db.query("SELECT a.created_at, a.meta, COALESCE(u.email, a.email) email FROM activity_logs a LEFT JOIN users u ON u.id=a.user_id WHERE a.action='log_purge' ORDER BY a.id DESC LIMIT 1");
        if (lastPurge) lastPurge.meta = JSON.parse(lastPurge.meta || '{}');
      } catch (e) { lastPurge = null; }

      res.render('maintenance', {
        templates: await waybill.list(),
        disks, mem: memory(), tables, dbName, version, dbSize, logs, keep, lastPurge,
        keeps: Object.entries(KEEP).map(([k, [label]]) => ({ k, label })),
        canEdit: canEdit(req.user), owners: OWNERS,
        node: process.version, host: os.hostname(), now: new Date(),
      });
    } catch (e) { next(e); }
  });

  // save the period ("auto keep log"); with action=purge also delete the older logs now
  app.post('/maintenance/logs', auth, admin, async (req, res, next) => {
    try {
      if (!canEdit(req.user)) {
        flash(req, 'error', req.t('เฉพาะ {email} เท่านั้นที่แก้ไขการตั้งค่านี้ได้', { email: OWNERS.join(', ') }));
        return res.redirect('/maintenance');
      }
      const keep = KEEP[req.body.keep] ? req.body.keep : 'off';
      const old = await getKeep();
      if (keep !== old) {
        await db.query("INSERT INTO app_settings (k, v, updated_by) VALUES ('log_keep', ?, ?) ON DUPLICATE KEY UPDATE v=VALUES(v), updated_by=VALUES(updated_by)", [keep, req.user.id]);
        log(req, 'log_keep', { from: old, to: keep });
      }
      if (req.body.action === 'purge') {
        if (keep === 'off') { flash(req, 'error', req.t('เลือกระยะเวลาเก็บ log ก่อน Purge')); return res.redirect('/maintenance'); }
        const r = await purge(keep);
        log(req, 'log_purge', { keep, ...r });
        flash(req, 'ok', req.t('Purge แล้ว: ลบ log ที่เก่ากว่า {p} ทั้งหมด {n} รายการ', { p: req.t(KEEP[keep][0]), n: (r.activity_logs + r.check_logs).toLocaleString() }));
      } else {
        flash(req, 'ok', keep === 'off' ? req.t('บันทึกแล้ว: เก็บ log ทั้งหมด (ไม่ลบอัตโนมัติ)')
          : req.t('บันทึกแล้ว: เก็บ log ย้อนหลัง {p} ระบบจะลบ log ที่เก่ากว่านี้อัตโนมัติทุก 6 ชั่วโมง', { p: req.t(KEEP[keep][0]) }));
      }
      res.redirect('/maintenance');
    } catch (e) { next(e); }
  });

  return { purge };
};
module.exports.KEEP = KEEP;
