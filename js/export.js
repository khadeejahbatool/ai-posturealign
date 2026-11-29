/**
 * export.js — annotated image (PNG/JPG), CSV (UTF-8 BOM), 1-page PDF report,
 * validation summary, Bland–Altman plot, Android download & Web Share.
 * Everything is generated on the device.
 */

import { fmt2, round2, RAD } from './geometry.js';

export const APP_VERSION = '1.6.0';
export const APP_NAME = 'AI PostureAlign – Pelvic Tilt Analyzer';
export const APP_AUTHOR = 'Dr. Syeda Khadija';

export const COLORS = { ASIS: '#e8590c', PSIS: '#1971c2', GT: '#2f9e44', wedge: '#ff922b', ref: '#15aabf', femur: '#ae3ec9', roi: '#fab005' };

/** Required columns — exact order. */
export const CSV_COLUMNS = [
  'Patient_ID', 'Session', 'Side', 'ASIS_X', 'ASIS_Y', 'PSIS_X', 'PSIS_Y', 'GT_X', 'GT_Y',
  'Calibration_Deg', 'Calibrated_APT_Deg', 'Detection_Status', 'Timestamp',
  // research extras (appended, never re-ordered)
  'Raw_APT_Deg', 'APT_Deg_Integer', 'Femur_Incl_Deg', 'ASIS_Conf', 'PSIS_Conf', 'GT_Conf',
  'AI_Model', 'Inference_ms', 'Image_Width', 'Image_Height', 'APECS_APT_Deg',
  'AI_Hip_to_GT_px', 'Trial',
];

/* ---------------- naming & time ---------------- */

const pad = (n, l = 2) => String(n).padStart(l, '0');

/** ISO 8601 local time with UTC offset, e.g. 2026-11-29T14:05:09+05:00 */
export function isoLocal(d = new Date()) {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const a = Math.abs(off);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

export function stamp(d = new Date()) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

const safe = s => String(s || 'NA').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'NA';

/** PatientID_Session_Side_YYYYMMDD-HHMM.ext */
export function fileName(rec, ext) {
  const d = rec.Timestamp ? new Date(rec.Timestamp) : new Date();
  const side = rec.Side && rec.Side.startsWith('R') ? 'RightLateral' : 'LeftLateral';
  const trial = +rec.Trial === 2 ? '_T2' : '';
  return `${safe(rec.Patient_ID)}_${safe(rec.Session)}${trial}_${side}_${stamp(isNaN(d) ? new Date() : d)}.${ext}`;
}

/* ---------------- CSV ---------------- */

function csvCell(v) {
  if (v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v))) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** @param {{names?: boolean}} opt  names: append a Patient_Name column (off by default — de-identified data) */
export function toCSV(records, opt = {}) {
  const cols = opt.names ? [...CSV_COLUMNS, 'Patient_Name'] : CSV_COLUMNS;
  const lines = [cols.join(',')];
  for (const r of records) lines.push(cols.map(c => csvCell(r[c])).join(','));
  return '﻿' + lines.join('\r\n') + '\r\n';
}

export function csvBlob(records, opt = {}) {
  return new Blob([toCSV(records, opt)], { type: 'text/csv;charset=utf-8' });
}

/* ---------------- download / share ---------------- */

/** iPhone / iPad (incl. iPadOS that reports itself as a Mac). */
export function isIOS() {
  return /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

/**
 * Save a file. Android / computers: normal download. iPhone: home-screen apps cannot download
 * files, so a small sheet appears whose button opens the iOS Share sheet (Save to Files,
 * WhatsApp, Mail, AirDrop …). The button press is a fresh user gesture, which iOS requires.
 */
export function downloadBlob(blob, name) {
  if (isIOS()) { iosSaveSheet(blob, name); return; }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function iosSaveSheet(blob, name) {
  document.querySelectorAll('.ios-save').forEach(e => e.remove());
  const wrap = document.createElement('div');
  wrap.className = 'ios-save';
  const kb = blob.size < 1048576 ? `${Math.max(1, Math.round(blob.size / 1024))} KB` : `${(blob.size / 1048576).toFixed(1)} MB`;
  wrap.innerHTML = `<div class="ios-card"><div class="ios-title">File ready</div><div class="ios-name"></div>
    <button class="btn primary block" data-a="share">⬆ Save / Share…</button>
    <button class="btn block" data-a="open">Open file</button>
    <button class="btn ghost block" data-a="close">Close</button>
    <p class="hint small">Choose <b>Save to Files</b> to keep it on the iPhone, or send it (WhatsApp, Mail, AirDrop).</p></div>`;
  wrap.querySelector('.ios-name').textContent = `${name} · ${kb}`;
  const file = new File([blob], name, { type: blob.type || 'application/octet-stream' });
  wrap.addEventListener('click', async (e) => {
    const a = e.target.closest('button') && e.target.closest('button').dataset.a;
    if (!a) { if (e.target === wrap) wrap.remove(); return; }
    if (a === 'close') { wrap.remove(); return; }
    if (a === 'share' && navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: name }); wrap.remove(); } catch (err) { if (err.name !== 'AbortError') alert('Sharing failed: ' + err.message); }
      return;
    }
    // fallback: open the file; iOS then offers its own Share → Save to Files
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank') || (location.href = url);
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  });
  document.body.appendChild(wrap);
}

export function canShareFiles() {
  try {
    return !!(navigator.canShare && navigator.canShare({ files: [new File(['x'], 'x.txt', { type: 'text/plain' })] }));
  } catch { return false; }
}

/** Web Share API (WhatsApp, Drive, e-mail…). Returns false if not supported. */
export async function shareBlob(blob, name, title) {
  const file = new File([blob], name, { type: blob.type });
  if (!navigator.canShare || !navigator.canShare({ files: [file] })) return false;
  try { await navigator.share({ files: [file], title: title || name }); } catch (e) { if (e.name !== 'AbortError') throw e; }
  return true;
}

export function canvasToBlob(canvas, type = 'image/jpeg', q = 0.92) {
  return new Promise((res, rej) => canvas.toBlob(b => (b ? res(b) : rej(new Error('Image encoding failed'))), type, q));
}

export function blobToDataURL(blob) {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(blob); });
}

/* ---------------- annotated image ---------------- */

/**
 * Draw the full-resolution annotated image in an APECS-like style.
 * @param {object} s  { image, markers, res (computeAll), calDeg, side, patient, status, roi, knee, aiNote }
 * @param {object} o  { grid, roi, femur }
 */
export function renderAnnotated(s, o = {}) {
  const W = s.image.width, H = s.image.height;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  ctx.drawImage(s.image, 0, 0);
  const u = Math.max(W, H) / 1000; // drawing unit ≈ 1 px on a 1000-px image
  drawAnnotations(ctx, s, o, u, W, H);
  return c;
}

/** Shared drawing (also used by the on-screen Results preview). */
export function drawAnnotations(ctx, s, o, u, W, H) {
  const { ASIS, PSIS, GT } = s.markers;
  const res = s.res;
  const cal = (s.calDeg || 0) / RAD;

  if (o.grid) {
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,0.28)'; ctx.lineWidth = 1 * u;
    const step = 50 * u;
    for (let x = 0; x < W; x += step) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); }
    for (let y = 0; y < H; y += step) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }
    ctx.restore();
  }
  if (o.roi && s.roi) {
    ctx.save(); ctx.setLineDash([10 * u, 8 * u]); ctx.strokeStyle = COLORS.roi; ctx.lineWidth = 2.5 * u;
    ctx.strokeRect(s.roi.x, s.roi.y, s.roi.w, s.roi.h); ctx.restore();
  }

  // calibrated horizontal reference (the TRUE horizontal as it appears in the photo), through ASIS
  if (ASIS) {
    ctx.save();
    ctx.setLineDash([14 * u, 8 * u]); ctx.strokeStyle = COLORS.ref; ctx.lineWidth = 2 * u;
    const L = Math.hypot(W, H);
    ctx.beginPath();
    ctx.moveTo(ASIS.x - Math.cos(cal) * L, ASIS.y - Math.sin(cal) * L);
    ctx.lineTo(ASIS.x + Math.cos(cal) * L, ASIS.y + Math.sin(cal) * L);
    ctx.stroke();
    ctx.restore();
  }

  // pelvic triangle (grey) GT–ASIS, GT–PSIS
  if (ASIS && PSIS && GT) {
    ctx.save(); ctx.strokeStyle = 'rgba(200,200,200,0.95)'; ctx.lineWidth = 3 * u;
    ctx.beginPath(); ctx.moveTo(ASIS.x, ASIS.y); ctx.lineTo(GT.x, GT.y); ctx.lineTo(PSIS.x, PSIS.y); ctx.stroke();
    ctx.restore();
  }

  // layout helpers: labels are pushed away from the (often small) pelvis with leader lines
  const a = s.side === 'R' ? 1 : -1;                     // +1: anterior is image-right
  const dAP = ASIS && PSIS ? Math.hypot(PSIS.x - ASIS.x, PSIS.y - ASIS.y) : 100 * u;
  const ringR = Math.max(4 * u, Math.min(9 * u, dAP * 0.09));
  const toward = (dir) => (dir > 0 ? 'left' : 'right');  // box extends in +x when anchored by its left edge

  // femur line GT → knee (AI-estimated)
  if (o.femur && s.knee && GT) {
    ctx.save(); ctx.setLineDash([8 * u, 6 * u]); ctx.strokeStyle = COLORS.femur; ctx.lineWidth = 2.5 * u;
    ctx.beginPath(); ctx.moveTo(GT.x, GT.y); ctx.lineTo(s.knee.x, s.knee.y); ctx.stroke();
    ctx.setLineDash([]);
    if (res && Number.isFinite(res.femurIncl)) {
      const dx = s.knee.x - GT.x;
      const dir = Math.abs(dx) > 30 * u ? Math.sign(dx) : a; // away from GT, anterior if the thigh is vertical
      label(ctx, `Femur ${fmt2(res.femurIncl)}° (AI)`, s.knee.x + dir * 30 * u, s.knee.y + 20 * u, u, COLORS.femur, 13, toward(dir), s.knee);
    }
    ctx.restore();
  }

  // APECS-style APT wedge: horizontal through ASIS toward PSIS, wedge up to ASIS–PSIS line
  if (ASIS && PSIS && res) {
    const toPsis = (Math.cos(cal) * (PSIS.x - ASIS.x) + Math.sin(cal) * (PSIS.y - ASIS.y)) >= 0 ? 0 : Math.PI;
    const a0 = cal + toPsis;
    const a1 = Math.atan2(PSIS.y - ASIS.y, PSIS.x - ASIS.x);
    let da = a1 - a0;
    while (da > Math.PI) da -= 2 * Math.PI;
    while (da < -Math.PI) da += 2 * Math.PI;
    const r = Math.max(20 * u, 0.75 * dAP);
    ctx.save();
    ctx.beginPath(); ctx.moveTo(ASIS.x, ASIS.y); ctx.arc(ASIS.x, ASIS.y, r, a0, a0 + da, da < 0); ctx.closePath();
    ctx.fillStyle = 'rgba(255,146,43,0.45)'; ctx.fill();
    ctx.strokeStyle = COLORS.wedge; ctx.lineWidth = 1.5 * u; ctx.stroke();
    // horizontal leg of the wedge
    ctx.beginPath(); ctx.moveTo(ASIS.x, ASIS.y); ctx.lineTo(ASIS.x + Math.cos(a0) * r * 1.3, ASIS.y + Math.sin(a0) * r * 1.3);
    ctx.strokeStyle = COLORS.wedge; ctx.lineWidth = 2.5 * u; ctx.stroke();
    // ASIS–PSIS line
    ctx.beginPath(); ctx.moveTo(ASIS.x, ASIS.y); ctx.lineTo(PSIS.x, PSIS.y);
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 4.5 * u; ctx.stroke();
    ctx.strokeStyle = COLORS.wedge; ctx.lineWidth = 2.5 * u; ctx.stroke();
    const mid = { x: (ASIS.x + PSIS.x) / 2, y: (ASIS.y + PSIS.y) / 2 };
    label(ctx, `APT ${fmt2(res.apt)}°`, mid.x, Math.min(ASIS.y, PSIS.y) - 150 * u, u, COLORS.wedge, 20, 'center', mid);
    ctx.restore();
  }

  // markers + labels (ASIS anterior, PSIS posterior, GT anterior-below)
  const place = {
    ASIS: p => [p.x + a * 70 * u, p.y - 75 * u, toward(a)],
    PSIS: p => [p.x - a * 70 * u, p.y - 75 * u, toward(-a)],
    GT: p => [p.x + a * 70 * u, p.y + 45 * u, toward(a)],
  };
  for (const k of ['ASIS', 'PSIS', 'GT']) {
    const p = s.markers[k];
    if (!p) continue;
    ctx.save();
    ctx.beginPath(); ctx.arc(p.x, p.y, ringR, 0, Math.PI * 2);
    ctx.lineWidth = 2.5 * u; ctx.strokeStyle = '#fff'; ctx.stroke();
    ctx.lineWidth = 1.5 * u; ctx.strokeStyle = COLORS[k]; ctx.stroke();
    ctx.beginPath(); ctx.arc(p.x, p.y, Math.max(1.5, 1.5 * u), 0, Math.PI * 2); ctx.fillStyle = COLORS[k]; ctx.fill();
    const [lx, ly, al] = place[k](p);
    label(ctx, k, lx, ly, u, COLORS[k], 16, al, p);
    ctx.restore();
  }

  // info panel
  if (s.patient) {
    const lines = [
      `Patient ${s.patient.id}  ·  ${s.patient.session}  ·  ${s.side === 'R' ? 'Right' : 'Left'} Lateral`,
      `${s.patient.dateText}`,
      res ? `Calibrated APT ${fmt2(res.apt)}°  ·  Raw ${fmt2(res.rawAPT)}°` : '',
      `Calibration ${fmt2(s.calDeg || 0)}°  ·  ${s.status || ''}`,
    ].filter(Boolean);
    ctx.save();
    const fs = 15 * u;
    ctx.font = `600 ${fs}px system-ui, sans-serif`;
    const w = Math.max(...lines.map(l => ctx.measureText(l).width)) + 20 * u;
    const h = lines.length * fs * 1.35 + 14 * u;
    ctx.fillStyle = 'rgba(0,0,0,0.62)';
    ctx.fillRect(10 * u, 10 * u, w, h);
    ctx.fillStyle = '#fff';
    lines.forEach((l, i) => ctx.fillText(l, 20 * u, 10 * u + 7 * u + fs * (i + 1) * 1.3 - 4 * u));
    ctx.restore();
  }
  // footer
  ctx.save();
  const fs = 12 * u;
  ctx.font = `${fs}px system-ui, sans-serif`;
  const txt = `AI-assisted (MediaPipe Pose)  ·  ${APP_NAME} v${APP_VERSION} by ${APP_AUTHOR}${s.aiNote ? '  ·  ' + s.aiNote : ''}`;
  const tw = ctx.measureText(txt).width;
  ctx.fillStyle = 'rgba(0,0,0,0.55)'; ctx.fillRect(W - tw - 26 * u, H - fs - 18 * u, tw + 16 * u, fs + 12 * u);
  ctx.fillStyle = '#fff'; ctx.fillText(txt, W - tw - 18 * u, H - 12 * u);
  ctx.restore();
}

/**
 * Label box. (x, y) = anchor of the box's vertical centre; align 'left' means the box
 * starts at x (extends right), 'right' ends at x, 'center' is centred on x.
 * If `from` is given, a thin leader line joins the point to the box.
 */
function label(ctx, text, x, y, u, color, size, align = 'left', from = null) {
  ctx.save();
  const fs = size * u;
  ctx.font = `700 ${fs}px system-ui, sans-serif`;
  const w = ctx.measureText(text).width + 14 * u;
  const h = fs + 12 * u;
  const bx = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x;
  const by = y - h / 2;
  if (from) {
    const cx = Math.max(bx, Math.min(bx + w, from.x)), cy = Math.max(by, Math.min(by + h, from.y));
    ctx.strokeStyle = 'rgba(255,255,255,0.95)'; ctx.lineWidth = 3 * u;
    ctx.beginPath(); ctx.moveTo(from.x, from.y); ctx.lineTo(cx, cy); ctx.stroke();
    ctx.strokeStyle = color; ctx.lineWidth = 1.4 * u; ctx.stroke();
  }
  ctx.fillStyle = 'rgba(255,255,255,0.93)';
  ctx.fillRect(bx, by, w, h);
  ctx.strokeStyle = color; ctx.lineWidth = 2 * u; ctx.strokeRect(bx, by, w, h);
  ctx.fillStyle = '#212529'; ctx.fillText(text, bx + 7 * u, by + fs + 2 * u);
  ctx.restore();
}

/* ---------------- PDF ---------------- */

const pdfSafe = s => String(s ?? '')
  .replace(/[∠]/g, 'angle ').replace(/[–—]/g, '-').replace(/[→]/g, '->').replace(/[✓]/g, 'OK').replace(/[·]/g, '|')
  .replace(/[^\x20-\x7E -ÿ]/g, '');

function newPDF() {
  const J = window.jspdf && window.jspdf.jsPDF;
  if (!J) throw new Error('PDF library (vendor/jspdf.umd.min.js) not loaded');
  return new J({ unit: 'mm', format: 'a4', orientation: 'portrait' });
}

/** 1-page A4 report for one record. `img` = annotated JPEG data URL. Optional validation page. */
export function buildReportPDF(rec, img, imgW, imgH, validation) {
  const doc = newPDF();
  const M = 12, PW = 210;
  doc.setFillColor(14, 140, 132); doc.rect(0, 0, PW, 22, 'F');
  doc.setTextColor(255); doc.setFont('helvetica', 'bold'); doc.setFontSize(14);
  doc.text(pdfSafe(APP_NAME), M, 10);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(10);
  doc.text('AI-Based Postural Alignment Assessment - Lateral pelvic tilt report', M, 16.5);
  doc.setTextColor(0);

  let y = 29;
  doc.setFontSize(9.5);
  const kv = (k, v, x, yy) => { doc.setFont('helvetica', 'bold'); doc.text(pdfSafe(k), x, yy); doc.setFont('helvetica', 'normal'); doc.text(pdfSafe(v), x + 27, yy); };
  kv('Patient ID', rec.Patient_ID + (rec.Patient_Name ? ` (${rec.Patient_Name})` : ''), M, y); kv('Date / time', new Date(rec.Timestamp).toLocaleString(), 110, y); y += 5;
  kv('Session', rec.Session + (+rec.Trial === 2 ? ' (Trial 2, retest)' : ''), M, y); kv('Examiner', rec.Examiner || '-', 110, y); y += 5;
  kv('Side', rec.Side, M, y); kv('Calibration', `${fmt2(rec.Calibration_Deg)} deg (${rec.CalibrationMethod || 'image horizontal'})`, 110, y); y += 5;
  doc.setFontSize(8.5); doc.setTextColor(90);
  doc.text(pdfSafe('Capture: lateral sagittal view, camera 3 m from patient on a level tripod at pelvis height; green markers on palpated ASIS, PSIS and greater trochanter.'), M, y + 1, { maxWidth: PW - 2 * M });
  doc.setTextColor(0);
  y += 8;

  // Portrait photo: image left (≤100 × 150 mm), tables right.
  // Landscape photo: image full width, tables in two columns below.
  const landscape = imgW > imgH;
  const maxW = landscape ? PW - 2 * M : 100, maxH = landscape ? 118 : 150;
  const s = Math.min(maxW / imgW, maxH / imgH);
  const iw = imgW * s, ih = imgH * s;
  const ix = landscape ? (PW - iw) / 2 : M;
  doc.addImage(img, 'JPEG', ix, y, iw, ih, undefined, 'FAST');
  doc.setDrawColor(180); doc.rect(ix, y, iw, ih);

  let x0, colW, ty;
  if (landscape) { x0 = M; colW = (PW - 2 * M - 6) / 2; ty = y + ih + 8; }
  else { x0 = M + Math.max(iw, 60) + 6; colW = PW - M - x0; ty = y + 2; }
  const col2 = landscape ? { x: M + colW + 6, y: ty } : null;
  const head = (t) => { doc.setFillColor(220, 244, 238); doc.rect(x0, ty - 4, colW, 6.2, 'F'); doc.setFont('helvetica', 'bold'); doc.setFontSize(10); doc.text(pdfSafe(t), x0 + 2, ty); ty += 6.5; doc.setFont('helvetica', 'normal'); doc.setFontSize(9); };
  const row = (k, v, bold) => { doc.setFont('helvetica', 'normal'); doc.text(pdfSafe(k), x0 + 2, ty); doc.setFont('helvetica', bold ? 'bold' : 'normal'); doc.text(pdfSafe(v), x0 + colW - 2, ty, { align: 'right' }); ty += 5; };

  head('Results');
  doc.setFontSize(9);
  row('Calibrated APT', `${fmt2(rec.Calibrated_APT_Deg)} deg`, true);
  doc.setFontSize(8); doc.setTextColor(70);
  doc.text(pdfSafe(rec.Interpretation || ''), x0 + 2, ty, { maxWidth: colW - 4 }); ty += 5;
  doc.setTextColor(0); doc.setFontSize(9);
  row('APT (integer, APECS-comparable)', `${rec.APT_Deg_Integer} deg`);
  row('Raw (uncalibrated) APT', `${fmt2(rec.Raw_APT_Deg)} deg`);
  row('Calibration offset', `${fmt2(rec.Calibration_Deg)} deg`);
  if (rec.Femur_Incl_Deg !== '' && rec.Femur_Incl_Deg !== null && rec.Femur_Incl_Deg !== undefined) row('Femur inclination (AI-estimated)', `${fmt2(rec.Femur_Incl_Deg)} deg`);
  if (rec.APECS_APT_Deg !== '' && rec.APECS_APT_Deg != null) row('APECS pelvis angle', `${fmt2(+rec.APECS_APT_Deg)} deg`);
  ty += 2;
  head('Markers (original image px)');
  doc.setFontSize(8.5);
  doc.setFont('helvetica', 'bold');
  doc.text('Marker', x0 + 2, ty); doc.text('X', x0 + 26, ty); doc.text('Y', x0 + 44, ty); doc.text('Conf.', x0 + colW - 2, ty, { align: 'right' }); ty += 4.6;
  doc.setFont('helvetica', 'normal');
  for (const k of ['ASIS', 'PSIS', 'GT']) {
    doc.text(k, x0 + 2, ty); doc.text(String(rec[k + '_X']), x0 + 26, ty); doc.text(String(rec[k + '_Y']), x0 + 44, ty);
    const cf = rec[k + '_Conf'];
    doc.text(cf === '' || cf == null ? '-' : `${Math.round(cf * 100)}%`, x0 + colW - 2, ty, { align: 'right' }); ty += 4.6;
  }
  ty += 2;
  if (col2) { x0 = col2.x; ty = col2.y; } // second column (landscape layout)
  head('Detection status');
  doc.setFontSize(8.5);
  doc.text(pdfSafe(rec.Detection_Status), x0 + 2, ty, { maxWidth: colW - 4 }); ty += 9;
  head('AI model');
  doc.setFontSize(8);
  const ai = [
    rec.AI_Model,
    `MediaPipe tasks-vision ${rec.TasksVisionVersion || ''} | ${rec.Delegate || ''} delegate | ${rec.Inference_ms} ms`,
    `Image ${rec.Image_Width} x ${rec.Image_Height} px`,
    rec.AI_Hip_to_GT_px !== '' && rec.AI_Hip_to_GT_px != null ? `Pose hip landmark to GT sticker: ${fmt2(+rec.AI_Hip_to_GT_px)} px` : '',
    `App v${rec.App_Version || APP_VERSION}`,
  ].filter(Boolean);
  ai.forEach(l => { const lines = doc.splitTextToSize(pdfSafe(l), colW - 4); doc.text(lines, x0 + 2, ty); ty += 4 * lines.length; });
  if (rec.Notes) {
    ty += 2; head('Notes'); doc.setFontSize(8);
    const lines = doc.splitTextToSize(pdfSafe(rec.Notes), colW - 4).slice(0, 8);
    doc.text(lines, x0 + 2, ty); ty += 4 * lines.length;
  }

  footer(doc);
  if (validation) addValidationPage(doc, validation);
  return doc.output('blob');
}

function footer(doc) {
  doc.setDrawColor(200); doc.line(12, 281, 198, 281);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8); doc.setTextColor(90);
  doc.text('AI-assisted measurement for research use; clinical interpretation by a qualified professional is required.', 12, 286);
  doc.text(`Generated on-device by ${pdfSafe(APP_NAME)} v${APP_VERSION} - app by ${APP_AUTHOR} - no data left this device.`, 12, 290);
  doc.setTextColor(0);
}

/** Validation & reliability summary as PDF page(s) (appended to a report, or alone). */
export function addValidationPage(doc, v) {
  doc.addPage();
  const M = 12, PW = 210;
  let y = 18;
  const need = (h) => { if (y + h > 276) { footer(doc); doc.addPage(); y = 18; } };
  doc.setFont('helvetica', 'bold'); doc.setFontSize(14);
  doc.text('Validity and reliability of the AI PostureAlign APT measurement', M, y); y += 6;
  doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(90);
  doc.text(pdfSafe(`Generated ${new Date().toLocaleString()} | ${v.participants} participant(s), ${v.totalRecords} analyses | acceptable limits of agreement +/-${fmt2(v.loaLimit)} deg | planned n = ${v.target}`), M, y);
  doc.setTextColor(0); y += 7;

  // table
  const cols = ['Comparison', 'n', 'ICC(2,1) [95% CI]', 'Bias', '95% LoA', 'r [95% CI]', 'SEM', 'MDC95'];
  const xs = [M, 58, 66, 102, 116, 145, 178, 191];
  doc.setFillColor(220, 244, 238); doc.rect(M, y - 4, PW - 2 * M, 6, 'F');
  doc.setFont('helvetica', 'bold'); doc.setFontSize(7.8);
  cols.forEach((c, i) => doc.text(c, xs[i], y));
  doc.setFont('helvetica', 'normal'); y += 6;
  for (const p of [...v.pairs, v.reliability]) {
    const s = p.stats;
    const vals = s.n >= 3
      ? [p.label, String(s.n), `${fmt2(s.icc)} [${fmt2(s.iccLo)}, ${fmt2(s.iccHi)}]`, fmt2(s.bias), `${fmt2(s.loaLow)} to ${fmt2(s.loaHigh)}`,
        `${fmt2(s.r)} [${fmt2(s.rLo)}, ${fmt2(s.rHi)}]`, fmt2(s.sem), fmt2(s.mdc95)]
      : [p.label, String(s.n), 'insufficient data (n < 3)', '', '', '', '', ''];
    vals.forEach((c, i) => doc.text(pdfSafe(c), xs[i], y, i === 0 ? { maxWidth: 45 } : undefined));
    y += 8;
  }
  doc.setFontSize(7.5); doc.setTextColor(90);
  doc.text('ICC(2,1): two-way random effects, absolute agreement, single measures (McGraw & Wong 1996); interpretation per Koo & Li (2016). LoA: Bland-Altman bias +/- 1.96 SD.', M, y, { maxWidth: PW - 2 * M });
  doc.text('SEM = SD x sqrt(1 - ICC); MDC95 = 1.96 x sqrt(2) x SEM. Angles in degrees.', M, y + 7.5, { maxWidth: PW - 2 * M });
  doc.setTextColor(0); y += 15;

  // narrative
  need(20);
  doc.setFont('helvetica', 'bold'); doc.setFontSize(10); doc.text('Summary', M, y); y += 5;
  doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5);
  for (const para of [v.headline, ...v.report]) {
    const lines = doc.splitTextToSize(pdfSafe(para), PW - 2 * M);
    need(lines.length * 4 + 3);
    doc.text(lines, M, y); y += lines.length * 4 + 3;
  }

  // plots
  for (const p of [...v.pairs, v.reliability]) {
    if (!p.plot) continue;
    need(70);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(9); doc.text(pdfSafe(`Bland-Altman: ${p.label}`), M, y);
    doc.addImage(p.plot, 'PNG', M, y + 2, 120, 60);
    y += 68;
  }
  footer(doc);
  return doc;
}

export function buildValidationPDF(v) {
  const doc = newPDF();
  addValidationPage(doc, v);
  doc.deletePage(1);
  return doc.output('blob');
}

export function validationCSV(v) {
  const head = ['Comparison', 'n', 'Mean_A', 'SD_A', 'Mean_B', 'SD_B', 'Bias_A_minus_B', 'SD_Diff', 'LoA_Lower', 'LoA_Upper',
    'ICC_2_1', 'ICC_CI95_Lower', 'ICC_CI95_Upper', 'ICC_Interpretation', 'Pearson_r', 'r_CI95_Lower', 'r_CI95_Upper', 'r_p_value',
    'SEM', 'MDC95', 'Mean_Abs_Diff', 'LoA_Within_Acceptable', 'Acceptable_LoA_Deg', 'Conclusion'];
  const r3 = x => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : '');
  const rows = [...v.pairs, v.reliability].map(p => {
    const s = p.stats || {};
    if (!(s.n >= 3)) return [p.label, s.n || 0, ...Array(head.length - 3).fill(''), 'insufficient data'];
    return [p.label, s.n, round2(s.meanA), round2(s.sdA), round2(s.meanB), round2(s.sdB), round2(s.bias), round2(s.sdDiff),
      round2(s.loaLow), round2(s.loaHigh), r3(s.icc), r3(s.iccLo), r3(s.iccHi), s.iccLabel, r3(s.r), r3(s.rLo), r3(s.rHi),
      Number.isFinite(s.rP) ? (s.rP < 0.001 ? '<0.001' : r3(s.rP)) : '', round2(s.sem), round2(s.mdc95), round2(s.meanAbsDiff),
      p.verdict.within ? 'yes' : 'no', v.loaLimit, p.verdict.text];
  });
  const d = v.detection;
  const extra = [[], ['AI detection', 'n analyses', d.n, 'auto-detected', d.auto, 'auto %', round2(d.autoPct), 'adjusted', d.adjusted, 'manual', d.manual, 'low-light pass', d.lowLight]];
  return new Blob(['﻿' + [head, ...rows, ...extra].map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' });
}

/** Bland–Altman scatter: x = mean of methods, y = difference, with bias & LoA lines. */
export function drawBlandAltman(canvas, ba, nameA, nameB, limit) {
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  const css = getComputedStyle(document.documentElement);
  const fg = canvas.dataset.print ? '#222' : (css.getPropertyValue('--fg').trim() || '#222');
  const bg = canvas.dataset.print ? '#fff' : (css.getPropertyValue('--card').trim() || '#fff');
  ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
  const pl = 52, pr = 92, pt = 14, pb = 38;
  if (!ba || ba.n < 3) { ctx.fillStyle = fg; ctx.font = '14px system-ui'; ctx.fillText('Not enough paired data (need ≥ 3).', 20, H / 2); return; }
  const xs = ba.means, ys = ba.diffs;
  let x0 = Math.min(...xs), x1 = Math.max(...xs);
  let y0 = Math.min(...ys, ba.loaLow, limit ? -limit : 0), y1 = Math.max(...ys, ba.loaHigh, limit ? limit : 0);
  const px = (x1 - x0) * 0.1 || 1, py = (y1 - y0) * 0.15 || 1;
  x0 -= px; x1 += px; y0 -= py; y1 += py;
  const X = v => pl + (v - x0) / (x1 - x0) * (W - pl - pr);
  const Y = v => pt + (1 - (v - y0) / (y1 - y0)) * (H - pt - pb);
  ctx.strokeStyle = fg; ctx.globalAlpha = 0.5; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(pl, pt); ctx.lineTo(pl, H - pb); ctx.lineTo(W - pr, H - pb); ctx.stroke();
  ctx.globalAlpha = 1;
  ctx.fillStyle = fg; ctx.font = '12px system-ui';
  for (let i = 0; i <= 4; i++) {
    const vy = y0 + (y1 - y0) * i / 4, vx = x0 + (x1 - x0) * i / 4;
    ctx.fillText(vy.toFixed(1), 6, Y(vy) + 4);
    ctx.fillText(vx.toFixed(1), X(vx) - 10, H - pb + 16);
  }
  ctx.fillText(`Mean of ${nameA} and ${nameB} (°)`, pl + 10, H - 4);
  ctx.save(); ctx.translate(14, H / 2 + 50); ctx.rotate(-Math.PI / 2); ctx.restore();
  const hline = (v, col, dash, text) => {
    ctx.save(); ctx.strokeStyle = col; ctx.lineWidth = 1.6; ctx.setLineDash(dash);
    ctx.beginPath(); ctx.moveTo(pl, Y(v)); ctx.lineTo(W - pr, Y(v)); ctx.stroke(); ctx.restore();
    ctx.fillStyle = col; ctx.font = '600 11px system-ui'; ctx.fillText(text, W - pr + 4, Y(v) + 4);
  };
  hline(0, '#868e96', [2, 3], '0');
  if (limit) { hline(limit, '#2b8a3e', [2, 5], `accept. +${limit}`); hline(-limit, '#2b8a3e', [2, 5], `accept. −${limit}`); }
  hline(ba.bias, '#1971c2', [], `bias ${ba.bias.toFixed(2)}`);
  hline(ba.loaHigh, '#e03131', [6, 4], `+1.96SD ${ba.loaHigh.toFixed(2)}`);
  hline(ba.loaLow, '#e03131', [6, 4], `−1.96SD ${ba.loaLow.toFixed(2)}`);
  ctx.fillStyle = '#e8590c';
  for (let i = 0; i < xs.length; i++) { ctx.beginPath(); ctx.arc(X(xs[i]), Y(ys[i]), 4, 0, Math.PI * 2); ctx.fill(); }
  ctx.fillStyle = fg; ctx.font = '11px system-ui';
  ctx.fillText(`Difference ${nameA} − ${nameB} (°)`, pl + 6, pt + 10);
}
