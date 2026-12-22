// Prints a label page on the Xprinter XP-420B: the page becomes a black and white picture in a TSPL job (SIZE, GAP, DIRECTION,
// SPEED, DENSITY, BITMAP, PRINT). Same commands, picture rules and default settings as the xp420b project
// (github.com/RNPPawungS/xp420b); the browser only sends the bytes to the printer over Bluetooth (public/xp420b.js).
const { createCanvas, loadImage } = require('@napi-rs/canvas');

const DPMM = 8; // 203 dpi
const EDGE = DPMM; // 1 mm free on each side
const THRESHOLD = 160;
// setting -> [default, min, max]
const SETTINGS = { w: [100, 20, 108], h: [150, 10, 300], gap: [2, 0, 10], den: [15, 0, 15], spd: [2, 2, 6], ox: [0, -20, 20], oy: [0, -20, 20] };

function settings(q = {}) {
  return Object.fromEntries(Object.entries(SETTINGS).map(([k, [def, min, max]]) => {
    const v = parseFloat(q[k]);
    return [k, Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : def];
  }));
}
const size = (s) => { const wb = Math.ceil((s.w * DPMM) / 8); return { wb, W: wb * 8, H: Math.round(s.h * DPMM) }; };
const head = (s) => `\r\nSIZE ${s.w} mm,${s.h} mm\r\nGAP ${s.gap} mm,0 mm\r\nDIRECTION 1\r\nREFERENCE 0,0\r\nSPEED ${Math.round(s.spd)}\r\nDENSITY ${Math.round(s.den)}\r\nCLS\r\n`;
const grey = (d, i) => d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;

async function draw(page, viewport, w, h) {
  const canvas = createCanvas(w, h); const g = canvas.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
  await page.render({ canvas, canvasContext: g, viewport }).promise;
  return canvas;
}

/** The part of the picture that is not white. */
function inkBox(canvas) {
  const { width: w, height: h } = canvas; const d = canvas.getContext('2d').getImageData(0, 0, w, h).data;
  let a = w; let b = h; let e = -1; let f = -1;
  for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i += 4) if (grey(d, i) < 235) { if (x < a) a = x; if (x > e) e = x; if (y < b) b = y; f = y; }
  if (e < 0) return { x: 0, y: 0, w, h };
  a = Math.max(0, a - 1); b = Math.max(0, b - 1);
  return { x: a, y: b, w: Math.min(w, e + 2) - a, h: Math.min(h, f + 2) - b };
}

function pack(d, W, H) {
  const wb = W / 8; const bits = Buffer.alloc(wb * H, 255); // TSPL: bit 0 = black
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (grey(d, (y * W + x) * 4) < THRESHOLD) bits[y * wb + (x >> 3)] &= ~(128 >> (x & 7));
  return bits;
}

/** The page without its white margins, as large as the label allows (turned when that is clearly larger), black and white. */
async function labelBitmap(page, s) {
  const { wb, W, H } = size(s);
  const v = page.getViewport({ scale: 1 }); const q = 1200 / Math.max(v.width, v.height);
  const pv = page.getViewport({ scale: q });
  const b = inkBox(await draw(page, pv, Math.round(pv.width), Math.round(pv.height)));
  const up = Math.min((W - 2 * EDGE) / b.w, (H - 2 * EDGE) / b.h); const side = Math.min((W - 2 * EDGE) / b.h, (H - 2 * EDGE) / b.w);
  const turn = side > up * 1.15; const k = turn ? side : up;
  // drawn again at the exact size of the printer's dots, so that bars and letters stay sharp
  const pic = await draw(page, page.getViewport({ scale: q * k, offsetX: -b.x * k, offsetY: -b.y * k }), 2 * Math.round((b.w * k) / 2), 2 * Math.round((b.h * k) / 2));
  const canvas = createCanvas(W, H); const g = canvas.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
  g.translate(W / 2 + Math.round(s.ox * DPMM), H / 2 + Math.round(s.oy * DPMM)); if (turn) g.rotate(Math.PI / 2);
  g.drawImage(pic, -pic.width / 2, -pic.height / 2);
  return { bits: pack(g.getImageData(0, 0, W, H).data, W, H), wb, W, H };
}

/**
 * The whole picture in one BITMAP, white parts too: this is the job that is known to print. Labels sent as cut pictures did not
 * come out here (together with an early disconnect, PR 49) and were taken back in the xp420b project.
 */
function bitmapJob(r, s) {
  return Buffer.concat([Buffer.from(`${head(s)}BITMAP 0,0,${r.wb},${r.H},0,`), r.bits, Buffer.from('\r\nPRINT 1,1\r\n')]);
}

const labelJob = async (page, s) => bitmapJob(await labelBitmap(page, s), s);

/** The picture of labelBitmap as a PNG (lossless: the same dots come back from readPng). */
async function writePng({ bits, wb, W, H }) {
  const canvas = createCanvas(W, H); const g = canvas.getContext('2d'); const im = g.createImageData(W, H);
  for (let y = 0, i = 0; y < H; y++) for (let x = 0; x < W; x++, i += 4) { im.data.fill(bits[y * wb + (x >> 3)] & (128 >> (x & 7)) ? 255 : 0, i, i + 3); im.data[i + 3] = 255; }
  g.putImageData(im, 0, 0);
  return canvas.encode('png');
}
async function readPng(buf) {
  const pic = await loadImage(buf); const W = pic.width; const H = pic.height;
  const canvas = createCanvas(W, H); const g = canvas.getContext('2d'); g.drawImage(pic, 0, 0);
  return { bits: pack(g.getImageData(0, 0, W, H).data, W, H), wb: W / 8, W, H };
}
/** Whether a label with these settings is the stored picture: default size and place (speed and darkness are only commands). */
const isStored = (s) => ['w', 'h', 'ox', 'oy'].every((k) => s[k] === SETTINGS[k][0]);

function testJob(s) {
  const { W, H } = size(s);
  return Buffer.from(`${head(s)}BOX 16,16,${W - 16},${H - 16},4\r\nTEXT 48,60,"3",0,2,2,"XP-420B OK"\r\nTEXT 48,130,"3",0,1,1,"${s.w} x ${s.h} mm"\r\nQRCODE 48,190,M,8,A,0,"XP-420B"\r\nPRINT 1,1\r\n`);
}

module.exports = { SETTINGS, settings, labelBitmap, labelJob, bitmapJob, writePng, readPng, isStored, testJob };
