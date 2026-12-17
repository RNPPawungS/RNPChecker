// Google Drive for the box photos of "บันทึก Dimension" (dimension.js), with the same service account as the Google Sheet
// connector (GOOGLE_SERVICE_ACCOUNT_FILE). The folder (GOOGLE_DRIVE_FOLDER_ID) must be shared with the service account
// as Editor (Content manager in a Shared Drive).
//
// Note: a service account has no storage of its own. Google refuses an upload into a folder in someone's My Drive with
// "Service Accounts do not have storage quota": the folder then has to be in a Shared Drive. The photo stays in the upload
// queue (with that error on the data page) until it can be uploaded.
const { accessToken } = require('./sheet');

const SCOPE = 'https://www.googleapis.com/auth/drive';
const DEFAULT_FOLDER = '1I291CfLJV9nAw0ZyKuBnZwItGFQK5LR_'; // https://drive.google.com/drive/folders/1I291CfLJV9nAw0ZyKuBnZwItGFQK5LR_

function config() {
  const e = process.env;
  return {
    folder: (e.GOOGLE_DRIVE_FOLDER_ID ?? DEFAULT_FOLDER).trim(), // unset: the RNP folder; set empty to turn the upload off
    keyFile: (e.GOOGLE_SERVICE_ACCOUNT_FILE || '').trim(),
    share: (e.GOOGLE_DRIVE_SHARE_ANYONE || 'true').trim() !== 'false',
  };
}
const enabled = () => { const c = config(); return !!(c.folder && c.keyFile); };

async function call(url, opts = {}) {
  const c = config();
  const r = await fetch(url, {
    ...opts,
    headers: { Authorization: `Bearer ${await accessToken(c.keyFile, SCOPE)}`, ...(opts.headers || {}) },
    signal: AbortSignal.timeout(120000),
  });
  if (r.status === 204) return {};
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = j.error?.message || r.statusText;
    const quota = /storage quota/i.test(msg);
    const e = new Error(quota
      ? `Google Drive: service account ไม่มีพื้นที่เก็บไฟล์ใน My Drive ให้ย้าย folder ไปไว้ใน Shared Drive (${msg})`
      : r.status === 403 || r.status === 404
        ? `เข้าถึง folder ใน Google Drive ไม่ได้ (${r.status}): ${msg} (แชร์ folder ให้ service account เป็น Editor หรือยัง?)`
        : `Google Drive ตอบกลับผิดพลาด (${r.status}): ${msg}`);
    e.status = r.status;
    throw e;
  }
  return j;
}

/** Uploads a JPEG into the folder; returns { id, url } (url = the share link written to img_url). */
async function upload(name, buf) {
  const c = config();
  const b = 'rnp' + Date.now().toString(36);
  const meta = JSON.stringify({ name, parents: [c.folder], mimeType: 'image/jpeg' });
  const body = Buffer.concat([
    Buffer.from(`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${b}\r\nContent-Type: image/jpeg\r\n\r\n`),
    buf,
    Buffer.from(`\r\n--${b}--`),
  ]);
  const f = await call('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink', {
    method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${b}` }, body,
  });
  if (c.share) {
    // "anyone with the link can view", so the link opens for everyone; a domain may forbid it (the file then keeps the folder's sharing)
    await call(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(f.id)}/permissions?supportsAllDrives=true`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'reader', type: 'anyone' }),
    }).catch((e) => console.error('drive share', name, e.message));
  }
  return { id: f.id, url: `https://drive.google.com/file/d/${f.id}/view?usp=sharing` };
}

/**
 * Takes a photo out of the folder (a deleted box, or the old photo of an overwritten box): moved to the Drive trash, which a
 * "Content manager" of a Shared Drive may do (deleting for good needs "Manager"); Drive empties the trash after 30 days.
 * A file already gone counts as removed. Returns true when it is out of the folder; never throws.
 */
async function remove(id) {
  if (!id || !enabled()) return !id;
  try {
    await call(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?supportsAllDrives=true&fields=id`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }),
    });
    return true;
  } catch (e) {
    if (e.status === 404) return true;
    console.error('drive delete', id, e.message);
    return false;
  }
}

module.exports = { enabled, upload, remove, config };
