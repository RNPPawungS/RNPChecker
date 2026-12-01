// "Android API Status" in the header (_head.ejs), next to the Google Sheet API Status.
// The web server is the Android Checker app's API, so the API is up when this server and its database answer.
// Requests from the app (User-Agent "RNPChecker-Android/<version>") are tracked in memory (lost on restart):
// the devices that called the API in the last 10 minutes, and the status code of the latest call
// (a 5xx in the last 10 minutes means the app is getting server errors right now).
const UA = /RNPChecker-Android\/([\w.-]+)/;
const ACTIVE_MS = 10 * 60 * 1000;
const KEEP_MS = 24 * 3600 * 1000;
const DB_EVERY_MS = 15 * 1000;

module.exports = function appStatus(db) {
  const devices = new Map(); // user|ip|version -> { name, version, ip, at }
  let last = null;           // latest app request: { at, code, path }
  const dbc = { at: 0, ok: true, error: null, busy: false };

  /** Middleware: mount before appAuth.bearer so refused tokens (401) are seen too. */
  function track(req, res, next) {
    const m = UA.exec(req.get('user-agent') || '');
    if (!m || !req.path.startsWith('/api/')) return next();
    res.on('finish', () => {
      const t = Date.now();
      last = { at: t, code: res.statusCode, path: req.path };
      if (req.user) devices.set(`${req.user.id}|${req.ip}|${m[1]}`, { name: req.user.name || req.user.email, version: m[1], ip: req.ip, at: t });
      if (devices.size > 200) for (const [k, v] of devices) if (t - v.at > KEEP_MS) devices.delete(k);
    });
    next();
  }

  // database check, at most every 15 s, in the background (live() stays synchronous for the page render)
  function pingDb() {
    if (dbc.busy || Date.now() - dbc.at < DB_EVERY_MS) return;
    dbc.busy = true;
    Promise.race([db.query('SELECT 1'), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 5000))])
      .then(() => { dbc.ok = true; dbc.error = null; })
      .catch((e) => { dbc.ok = false; dbc.error = e.message; })
      .finally(() => { dbc.at = Date.now(); dbc.busy = false; });
  }

  /** ok = the API answers; error = the database does not answer or the app's latest call got a server error. */
  function live({ admin = false } = {}) {
    pingDb();
    const t = Date.now();
    const sec = (at) => Math.max(0, Math.round((t - at) / 1000));
    const active = [...devices.values()].filter((d) => t - d.at < ACTIVE_MS).sort((a, b) => b.at - a.at);
    let state = 'ok'; let error = null;
    if (!dbc.ok) { state = 'error'; error = 'ฐานข้อมูลไม่ตอบสนอง'; }
    else if (last && last.code >= 500 && t - last.at < ACTIVE_MS) { state = 'error'; error = `HTTP ${last.code} ${last.path}`; }
    return {
      state,
      error,
      devices: active.length,
      lastAgo: last ? sec(last.at) : null,
      list: admin ? active.slice(0, 10).map((d) => ({ name: d.name, version: d.version, ip: d.ip, ago: sec(d.at) })) : undefined,
    };
  }

  return { track, live };
};
