// Reads Waybill No. and Box No. from shipping label PDFs (one label per page), at the fixed spots ("zones") of a template.
//
// A template (table waybill_templates, set on Maintenance › Template ใบปะหน้า) has up to three zones, each
//   { x, y, w, h, re }   position as a fraction (0..1) of the page from its top left corner, and an optional regular
//                        expression that picks the number out of the text there (group 1, or the whole match)
//   waybill  Waybill No.
//   box      Box No. (may list several: "81000-1 81000-2 81000-3")
//   piece    optional, "2 OF 3" / "2/3": says which of several Box No. belongs to this page
//
// A page with text (Aramex, SF, Thai Post, Taiwan) is read from the PDF text: exact. A page that is only a picture (UPS) is
// drawn and read with the barcode in the zone, else with OCR; what OCR read is marked (ocr: true) and comes with a picture of
// the zone, so that the user can compare them before importing.
const path = require('path');
const { createCanvas } = require('@napi-rs/canvas');
const barcode = require('./barcode');

const ZONES = ['waybill', 'box', 'piece'];
const OCR_SCALE = 3; // 216 dpi
const nodeDir = (name) => path.dirname(require.resolve(name + '/package.json'));

// ---------- PDF ----------
let pdfjs = null;
async function openPdf(buffer) {
  pdfjs = pdfjs || await import('pdfjs-dist/legacy/build/pdf.mjs');
  const dir = nodeDir('pdfjs-dist');
  return pdfjs.getDocument({
    data: new Uint8Array(buffer), verbosity: 0, isEvalSupported: false,
    standardFontDataUrl: path.join(dir, 'standard_fonts') + '/', cMapUrl: path.join(dir, 'cmaps') + '/', cMapPacked: true,
    wasmUrl: path.join(dir, 'wasm') + '/',
  }).promise;
}

/** The words of a page with the centre of each one as a fraction of the page. */
async function pageWords(page) {
  const v = page.getViewport({ scale: 1 });
  const { items } = await page.getTextContent();
  const words = [];
  for (const it of items) {
    if (!it.str || !it.str.trim()) continue;
    const [a, b, c, d, e, f] = pdfjs.Util.transform(v.transform, it.transform);
    const len = Math.hypot(a, b) || 1;
    // PDF.js gives no position per letter: a word sits at its share of the characters of the item
    for (const m of it.str.matchAll(/\S+/g)) {
      const along = ((m.index + m[0].length / 2) / it.str.length) * it.width;
      const x = e + (a / len) * along + c * 0.35; const y = f + (b / len) * along + d * 0.35;
      words.push({ s: m[0], x: x / v.width, y: y / v.height, flat: Math.abs(b) < 0.01 * len, size: Math.hypot(c, d) / v.height });
    }
  }
  return words;
}

/** Text of the words whose centre is inside the zone, in reading order. */
function zoneText(words, z) {
  const hit = words.filter((w) => w.x >= z.x && w.x <= z.x + z.w && w.y >= z.y && w.y <= z.y + z.h);
  const lines = [];
  for (const w of hit) { // turned text stays in the order of the file
    const l = w.flat && lines.find((o) => o.flat && Math.abs(o.y - w.y) < Math.max(o.size, w.size) * 0.5);
    if (l) l.words.push(w); else lines.push({ flat: w.flat, y: w.y, size: w.size, words: [w] });
  }
  return lines.sort((p, q) => p.y - q.y).map((l) => (l.flat ? l.words.sort((p, q) => p.x - q.x) : l.words).map((w) => w.s).join(' ')).join(' ').slice(0, 500);
}

async function renderPage(page, scale) {
  const viewport = page.getViewport({ scale });
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  await page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport, background: '#fff' }).promise;
  return canvas;
}

function crop(canvas, z) {
  const x = Math.floor(z.x * canvas.width); const y = Math.floor(z.y * canvas.height);
  const w = Math.max(1, Math.min(canvas.width - x, Math.ceil(z.w * canvas.width)));
  const h = Math.max(1, Math.min(canvas.height - y, Math.ceil(z.h * canvas.height)));
  const pad = 12; // OCR misses letters that touch the edge
  const out = createCanvas(w + pad * 2, h + pad * 2); const g = out.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, out.width, out.height);
  g.drawImage(canvas, x, y, w, h, pad, pad, w, h);
  return out;
}

// ---------- barcode / OCR (pages without text) ----------
let zxing = null;
async function readBarcodes(canvas) {
  if (!zxing) {
    zxing = await import('zxing-wasm/reader');
    const wasm = require('fs').readFileSync(path.join(path.dirname(require.resolve('zxing-wasm/reader')), '..', '..', 'reader', 'zxing_reader.wasm'));
    zxing.prepareZXingModule({ overrides: { wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) } });
  }
  const img = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
  const r = await zxing.readBarcodes(img, { tryHarder: true });
  return r.filter((x) => x.isValid).map((x) => x.text);
}

let ocr = null; let ocrIdle = null; // the OCR engine starts with the first picture and stops after 5 idle minutes
async function readOcr(canvas) {
  if (!ocr) {
    ocr = require('tesseract.js').createWorker('eng', 1, {
      langPath: path.join(nodeDir('@tesseract.js-data/eng'), '4.0.0_best_int'), cacheMethod: 'none', gzip: true,
    }).then(async (w) => { await w.setParameters({ tessedit_pageseg_mode: '6' }); return w; });
    ocr.catch(() => { ocr = null; });
  }
  const w = await ocr;
  clearTimeout(ocrIdle);
  const { data } = await w.recognize(canvas.toBuffer('image/png'));
  ocrIdle = setTimeout(() => { ocr = null; w.terminate().catch(() => {}); }, 5 * 60 * 1000);
  ocrIdle.unref();
  return data.text.replace(/\s+/g, ' ').trim().slice(0, 500);
}

// ---------- numbers ----------
/** What the pattern finds in the text (also when the number is printed with spaces: "1Z 999 ..."), or null. No pattern: the text. */
function pick(text, re) {
  if (!text) return null;
  if (!re) return text;
  const r = new RegExp(re, 'i');
  const m = r.exec(text) || r.exec(text.replace(/\s+/g, ''));
  return m ? (m[1] ?? m[0]).trim() || null : null;
}

/** UPS check digit of a 1Z number (only OCR needs it: a barcode has its own check). */
function upsOk(s) {
  if (!/^1Z[0-9A-Z]{16}$/.test(s)) return true;
  let sum = 0;
  [...s.slice(2, 17)].forEach((c, i) => { const n = /\d/.test(c) ? Number(c) : (c.charCodeAt(0) - 63) % 10; sum += i % 2 ? n * 2 : n; });
  return (10 - (sum % 10)) % 10 === Number(s[17]);
}

const waybillNo = (s) => barcode.waybill(s, { layout: false });

/** Box No. of this page: one number, or the n-th of several when the page says "n OF m" and there are m numbers. */
function boxNo(found, pieceText) {
  if (!found) return { box: '' };
  const all = [...new Set(found.split(/[\s,;]+/).map(barcode.strip).filter(Boolean))];
  if (all.length <= 1) return { box: all[0] || '' };
  const m = /(\d+?)\s*(?:[O0]F|\/)\s*(\d+)/i.exec(pieceText || ''); // OCR may read "1 OF 3" as "10F3"
  const n = m && Number(m[2]) === all.length ? Number(m[1]) : 0;
  return n >= 1 && n <= all.length ? { box: all[n - 1], boxes: all } : { box: '', boxes: all, warn: 'มีหลาย Box No.' };
}

/**
 * Reads one page with the templates given (the first whose Waybill No. and Box No. are both found wins).
 * Returns { template, waybill, box, boxes, warn, ocr, crop, texts } ; waybill / box are '' when not found.
 */
async function readPage(page, templates) {
  const words = await pageWords(page);
  const isText = words.length > 0;
  const canvas = isText ? null : await renderPage(page, OCR_SCALE);
  const read = async (z, codes) => {
    if (!z) return { text: '' };
    if (isText) { const text = zoneText(words, z); return { text, value: pick(text, z.re) }; }
    const c = crop(canvas, z);
    if (codes) {
      for (const code of await readBarcodes(c)) { const value = pick(code, z.re); if (value) return { text: code, value }; }
    }
    const text = await readOcr(c);
    return { text, value: pick(text, z.re), ocr: true, crop: c };
  };
  let best = null;
  for (const t of templates) {
    const wb = await read(t.zones.waybill, true);
    let waybill = wb.value ? waybillNo(wb.value).toUpperCase() : '';
    if (wb.ocr && !upsOk(waybill)) waybill = '';
    if (!waybill && best && !isText) continue; // not this template: spare the OCR of its Box No.
    const bx = await read(t.zones.box, false);
    const b = boxNo(bx.value, null);
    const piece = b.boxes ? await read(t.zones.piece, false) : null;
    const r = { template: t, waybill, ...(piece ? boxNo(bx.value, piece.text) : b), ocr: !!(wb.ocr || bx.ocr),
      crop: bx.crop ? 'data:image/png;base64,' + bx.crop.toBuffer('image/png').toString('base64') : null,
      texts: { waybill: wb.text, box: bx.text, ...(piece ? { piece: piece.text } : {}) } };
    const score = (x) => (x.waybill ? 2 : 0) + (x.box || x.boxes ? 1 : 0);
    if (!best || score(r) > score(best)) best = r;
    if (score(r) === 3) break;
  }
  // nothing found: no template fits this page
  return best && (best.waybill || best.box || best.boxes || templates.length === 1) ? best : { template: null, waybill: '', box: '', texts: {} };
}

/** The template that a label with this Waybill No. was read with, or null: for labels saved without it. Text and barcodes only, no OCR. */
async function whichTemplate(page, templates, waybill) {
  const words = await pageWords(page); const canvas = words.length ? null : await renderPage(page, OCR_SCALE); let first = null;
  for (const t of templates) {
    const z = t.zones.waybill;
    const texts = canvas ? await readBarcodes(crop(canvas, z)) : [zoneText(words, z)];
    if (!texts.some((x) => { const v = pick(x, z.re); return v && waybillNo(v).toUpperCase() === waybill.toUpperCase(); })) continue;
    if (canvas || pick(zoneText(words, t.zones.box), t.zones.box.re)) return t;
    first = first || t; // the Box No. is not where this template has it: another one may fit better
  }
  return first;
}

/** Checks zones from the settings page. Returns { zones } or { error (Thai source text) }. */
function checkZones(input) {
  const zones = {};
  for (const k of ZONES) {
    const z = input && input[k];
    if (!z) { if (k === 'piece') continue; return { error: 'ต้องกำหนดจุดอ่าน Waybill No. และ Box No.' }; }
    const n = ['x', 'y', 'w', 'h'].map((p) => Math.round(Number(z[p]) * 1e4) / 1e4);
    if (n.some((v) => !(v >= 0 && v <= 1)) || n[2] < 0.005 || n[3] < 0.005 || n[0] + n[2] > 1.001 || n[1] + n[3] > 1.001) return { error: 'ตำแหน่งจุดอ่านไม่ถูกต้อง' };
    const re = String(z.re || '').trim();
    if (re.length > 200) return { error: 'รูปแบบ (Regex) ไม่ถูกต้อง' };
    try { RegExp(re, 'i'); } catch (e) { return { error: 'รูปแบบ (Regex) ไม่ถูกต้อง' }; }
    zones[k] = { x: n[0], y: n[1], w: n[2], h: n[3], re };
  }
  return { zones };
}

module.exports = { openPdf, readPage, whichTemplate, renderPage, checkZones, pick, boxNo, upsOk, zoneText };
