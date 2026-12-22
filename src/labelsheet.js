// Compares the labels read from PDFs (waybill_labels) with the rows of the Google Sheet and works out what to write:
//   ocr_box / ocr_waybill   the numbers read from the PDF; the one that differs from CTN NO. / AWB gets a red background
//   Remark                  "Box No ใน pdf ไม่ถูกต้อง" / "AWB ใน pdf ไม่ถูกต้อง" (other text in the cell is kept after " | ")
// Only the two ocr_ columns are ever coloured. No Google calls here: sheet.js reads and writes (syncLabels).
const barcode = require('./barcode');

const SEP = ' | ';
const NOTE = { box: 'Box No ใน pdf ไม่ถูกต้อง', awb: 'AWB ใน pdf ไม่ถูกต้อง' };
const { boxKey } = barcode; // 81000-1 and 810001 are the same box
const awbKey = (v) => barcode.waybill(v, { layout: false }).toUpperCase();
/** remark with our note replaced by `note` ('' = taken out); everything else stays. */
const remarkWith = (old, note) => [note, ...String(old || '').split(SEP).map((p) => p.trim()).filter((p) => p && !Object.values(NOTE).includes(p))].filter(Boolean).join(SEP).slice(0, 1000);

/**
 * rows:   [{ line, box, awb, remark, ocrBox, ocrAwb }] of the sheet
 * labels: [{ id, box_no, waybill_no }]
 * Returns { results: [{ id, state, note }], writes: [{ line, ocrBox, ocrAwb, remark, bad: null | 'box' | 'awb' }] }.
 * The row of a label is found by its Box No. first, then by its AWB. The same Box No. on several rows (sent again with a new
 * AWB): the row with the same AWB, else the lowest one that does not already agree with another label.
 */
function compare(rows, labels) {
  const byBox = new Map(); const byAwb = new Map(); const byOcr = new Map();
  const add = (m, k, r) => { if (!k) return; if (!m.has(k)) m.set(k, []); m.get(k).push(r); };
  const good = new Set(); // lines whose own label was read and agrees
  for (const r of rows) {
    const b = boxKey(r.box); const w = awbKey(r.awb);
    add(byBox, b, r); add(byAwb, w, r);
    if (r.ocrBox || r.ocrAwb) add(byOcr, `${boxKey(r.ocrBox)} ${awbKey(r.ocrAwb)}`, r);
    if (b && w && boxKey(r.ocrBox) === b && awbKey(r.ocrAwb) === w) good.add(r.line);
  }
  const results = []; const writes = new Map();
  const list = labels.map((l) => {
    const b = boxKey(l.box_no); const w = awbKey(l.waybill_no);
    const exact = (byBox.get(b) || []).filter((r) => awbKey(r.awb) === w).pop();
    if (exact) good.add(exact.line);
    return { l, b, w, exact };
  });
  for (const { l, b, w, exact } of list) {
    const free = (m, k) => (m.get(k) || []).filter((r) => !good.has(r.line)).pop();
    let row = exact; let state = 'match'; let bad = null;
    if (!row) {
      row = free(byBox, b);
      if (row) { if (awbKey(row.awb)) { state = 'mismatch'; bad = 'awb'; } else state = 'noawb'; }
      else { row = free(byAwb, w); if (row) { state = 'mismatch'; bad = 'box'; } else state = 'missing'; }
    }
    results.push({ id: l.id, state, note: !bad ? null : bad === 'awb' ? `AWB: ${row.awb}` : `CTN NO.: ${row.box}` });
    // these numbers were written to another row before (it was the best match then): empty that row again
    for (const r of byOcr.get(`${b} ${w}`) || []) if (r !== row && !writes.has(r.line)) writes.set(r.line, { line: r.line, ocrBox: '', ocrAwb: '', remark: remarkWith(r.remark, ''), bad: null });
    if (!row) continue;
    const remark = remarkWith(row.remark, bad ? NOTE[bad] : '');
    if (row.ocrBox === l.box_no && row.ocrAwb === l.waybill_no && row.remark === remark) writes.delete(row.line); // already there
    else writes.set(row.line, { line: row.line, ocrBox: l.box_no, ocrAwb: l.waybill_no, remark, bad });
  }
  return { results, writes: [...writes.values()] };
}

module.exports = { compare, remarkWith, NOTE };
