/**
 * backup.js — move saved data between devices (laptop ↔ phone) without any server.
 *
 *   • Full backup: one JSON file with every record (+ annotated images, optional).
 *   • Restore: accepts that JSON file, or a CSV exported by any version of the app
 *     (so data from an older installation can be brought over).
 *   • Duplicates (same Patient_ID + Session + Trial + Timestamp) are skipped.
 *
 * The parsing / merging functions are pure and unit-tested; blob helpers need a browser.
 */

export const BACKUP_FORMAT = 'ai-posturealign-backup';
export const BACKUP_VERSION = 1;

const NUMERIC = new Set(['ASIS_X', 'ASIS_Y', 'PSIS_X', 'PSIS_Y', 'GT_X', 'GT_Y', 'Calibration_Deg', 'Calibrated_APT_Deg',
  'Raw_APT_Deg', 'APT_Deg_Integer', 'Femur_Incl_Deg', 'ASIS_Conf', 'PSIS_Conf', 'GT_Conf', 'Inference_ms',
  'Image_Width', 'Image_Height', 'APECS_APT_Deg', 'AI_Hip_to_GT_px', 'Trial', 'ASIS_GT_PSIS_Deg', 'Inclinometer_APT_Deg',
  'Examiner_No', 'Alignment_Deg', 'Alignment_Abs_Deg', 'R_X', 'R_Y', 'L_X', 'L_Y', 'R_Conf', 'L_Conf', 'APECS_Align_Deg']);

/** Identity of one analysis, used to skip duplicates when restoring. */
export function recordKey(r) {
  const trial = +r.Trial === 2 ? 2 : 1;
  const m = r.Measure === 'ASIS' || r.Measure === 'PSIS' ? r.Measure : 'APT';
  return `${String(r.Patient_ID ?? '').trim().toLowerCase()}|${r.Session}|${trial}|${r.Timestamp}` + (m === 'APT' ? '' : `|${m}`) + (+r.Examiner_No === 2 ? '|E2' : '');
}

/** RFC-4180 CSV parser (quotes, escaped quotes, CRLF/LF, UTF-8 BOM). Returns array of row objects. */
export function parseCSV(text) {
  text = String(text).replace(/^﻿/, '');
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some(c => c !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some(c => c !== '')) rows.push(row);
  if (!rows.length) return [];
  const head = rows[0].map(h => h.trim());
  return rows.slice(1).map(r => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}

/** Convert rows of an app CSV export into records (without images). */
export function recordsFromCSV(text) {
  const rows = parseCSV(text);
  if (!rows.length || !('Patient_ID' in rows[0]) || !('Calibrated_APT_Deg' in rows[0])) {
    throw new Error('This CSV was not exported by Align AI (columns Patient_ID / Calibrated_APT_Deg not found).');
  }
  return rows.filter(r => String(r.Patient_ID).trim()).map(r => {
    const rec = {};
    for (const [k, v] of Object.entries(r)) {
      const t = String(v).trim();
      rec[k] = NUMERIC.has(k) ? (t === '' || !Number.isFinite(+t) ? '' : +t) : t;
    }
    rec.Trial = rec.Trial === 2 ? 2 : 1;
    const apt = rec.Calibrated_APT_Deg;
    rec.Full = {
      apt: Number.isFinite(apt) ? apt : NaN,
      align: Number.isFinite(rec.Alignment_Deg) ? rec.Alignment_Deg : NaN,
      rawAPT: Number.isFinite(rec.Raw_APT_Deg) ? rec.Raw_APT_Deg : NaN,
      cal: Number.isFinite(rec.Calibration_Deg) ? rec.Calibration_Deg : 0,
      markers: ['ASIS', 'PSIS', 'GT'].every(m => Number.isFinite(rec[m + '_X']))
        ? Object.fromEntries(['ASIS', 'PSIS', 'GT'].map(m => [m, { x: rec[m + '_X'], y: rec[m + '_Y'] }])) : null,
    };
    if (!rec.Interpretation && Number.isFinite(apt)) {
      rec.Interpretation = apt > 0 ? 'Anterior pelvic tilt (ASIS lower than PSIS)' : apt < 0 ? 'Posterior pelvic tilt (ASIS higher than PSIS)' : 'Neutral';
    }
    rec.Imported = 'csv';
    return rec;
  });
}

/** Split incoming records into new ones and duplicates of what is already stored. */
export function mergePlan(existing, incoming) {
  const have = new Set(existing.map(recordKey));
  const add = [], skipped = [];
  for (const r of incoming) {
    const k = recordKey(r);
    if (have.has(k)) skipped.push(r); else { have.add(k); add.push(r); }
  }
  return { add, skipped };
}

/** Parse a backup JSON text → records with image fields still as data URLs. */
export function recordsFromBackupJSON(text) {
  let obj;
  try { obj = JSON.parse(text); } catch { throw new Error('The backup file is damaged (not valid JSON).'); }
  if (!obj || obj.format !== BACKUP_FORMAT || !Array.isArray(obj.records)) throw new Error('This is not an Align AI backup file.');
  return obj.records.map(r => { const c = { ...r }; delete c.id; return c; });
}

/* ---------------- browser helpers ---------------- */

const blobToDataURL = blob => new Promise((res, rej) => { const f = new FileReader(); f.onload = () => res(f.result); f.onerror = rej; f.readAsDataURL(blob); });

/** Build the backup file. */
export async function makeBackupBlob(records, { includeImages = true, appVersion = '' } = {}) {
  const out = [];
  for (const r of records) {
    const c = { ...r };
    delete c.id;
    c.annotatedJpeg = includeImages && r.annotatedJpeg ? await blobToDataURL(r.annotatedJpeg) : null;
    c.thumb = r.thumb ? await blobToDataURL(r.thumb) : null;
    out.push(c);
  }
  const doc = { format: BACKUP_FORMAT, version: BACKUP_VERSION, app: `Align AI ${appVersion}`, exported: new Date().toISOString(), count: out.length, includesImages: includeImages, records: out };
  return new Blob([JSON.stringify(doc)], { type: 'application/json' });
}

/** Turn data-URL image fields back into Blobs before saving to IndexedDB. */
export async function hydrateImages(rec) {
  for (const k of ['annotatedJpeg', 'thumb']) {
    if (typeof rec[k] === 'string' && rec[k].startsWith('data:')) rec[k] = await (await fetch(rec[k])).blob();
    else if (!(rec[k] instanceof Blob)) delete rec[k];
  }
  return rec;
}
