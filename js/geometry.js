/**
 * geometry.js — calibration rotation and all clinical angle formulas.
 *
 * COORDINATE SYSTEM (used everywhere in the app)
 *   Image pixel coordinates of the ORIGINAL (EXIF-corrected) photo:
 *   origin = top-left, +x = right, +y = DOWN.
 *   Angles called "image angles" are atan2(dy, dx) in this system, so a positive
 *   angle means the line descends to the right, i.e. it is rotated CLOCKWISE on screen.
 *
 * Pure functions only (no DOM) so they are unit-testable in the browser and in Node.
 */

export const RAD = 180 / Math.PI;

/** Round for display/export only — internal values keep full precision. */
export function round2(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  return Math.round(v * 100) / 100;
}

export function fmt2(v) {
  const r = round2(v);
  return r === null ? '—' : r.toFixed(2);
}

export function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * Rotate point p about centre c by `deg` degrees in image coordinates
 * (positive deg = clockwise on screen, because y points down).
 */
export function rotatePoint(p, c, deg) {
  const t = deg / RAD;
  const cs = Math.cos(t), sn = Math.sin(t);
  const dx = p.x - c.x, dy = p.y - c.y;
  return { x: c.x + dx * cs - dy * sn, y: c.y + dx * sn + dy * cs };
}

/**
 * STEP 1 — apply calibration.
 * Calibration_Deg is the image angle of a line that is truly horizontal in the
 * real world (or, in plumb mode, the deviation of a true plumb line from image
 * vertical). Rotating every point about the image centre by −Calibration_Deg
 * makes that reference line exactly horizontal again.
 *
 * @param {{ASIS,PSIS,GT}} pts  raw marker points
 * @param {number} calDeg       Calibration_Deg
 * @param {number} w,h          image size (rotation centre = image centre)
 */
export function calibratePoints(pts, calDeg, w, h) {
  const c = { x: w / 2, y: h / 2 };
  const out = {};
  for (const k of Object.keys(pts)) {
    out[k] = pts[k] ? rotatePoint(pts[k], c, -(calDeg || 0)) : null;
  }
  return out;
}

/**
 * STEP 2 — Anterior Pelvic Tilt (APT).
 *
 *   θ_APT = atan2( y'_ASIS − y'_PSIS , | x'_ASIS − x'_PSIS | ) × 180/π
 *
 * • y grows downward, so an ASIS that sits LOWER than the PSIS gives a
 *   positive value  → anterior pelvic tilt; ASIS higher → negative → posterior tilt.
 * • The absolute value of the horizontal distance makes the result independent
 *   of the side photographed (Left vs Right Lateral) — the same anatomical tilt
 *   gives the same sign either way.
 * • This equals the APECS "Full Posture – Lateral" pelvis angle: the angle between
 *   the ASIS–PSIS line and a horizontal line drawn through ASIS.
 *
 * @param {{x,y}} asis calibrated ASIS
 * @param {{x,y}} psis calibrated PSIS
 * @returns {number} degrees, full precision
 */
export function computeAPT(asis, psis) {
  const dy = asis.y - psis.y;
  const dx = Math.abs(asis.x - psis.x);
  return Math.atan2(dy, dx) * RAD;
}

/**
 * Femur inclination (AI-estimated): angle between the thigh line GT → knee
 * (knee = MediaPipe landmark 25/26) and TRUE vertical, using calibrated points.
 * Signed: positive = knee lies anterior to GT (hip flexion direction),
 * negative = knee posterior to GT (hip extension direction).
 * @param {'L'|'R'} side  Left Lateral → anterior is image-left.
 */
export function femurInclination(gt, knee, side) {
  const ant = anteriorSign(side);
  const dxAnt = (knee.x - gt.x) * ant;
  const dy = knee.y - gt.y; // downward
  return Math.atan2(dxAnt, dy) * RAD;
}

/** +1 if anterior is image-right (Right Lateral), −1 if image-left (Left Lateral). */
export function anteriorSign(side) {
  return side === 'R' ? 1 : -1;
}

/** Normalise an angle to (−90°, 90°] — a line has no direction. */
export function normLineDeg(a) {
  while (a > 90) a -= 180;
  while (a <= -90) a += 180;
  return a;
}

/**
 * Calibration offset from a user reference line (two endpoints).
 *   mode 'horizontal': image angle of the line (a true horizontal should read 0).
 *   mode 'plumb'     : deviation of the line from image vertical, with the same
 *                      clockwise-positive convention, so the same rotation fixes both.
 */
export function referenceLineOffset(p1, p2, mode) {
  const a = Math.atan2(p2.y - p1.y, p2.x - p1.x) * RAD;
  return mode === 'plumb' ? normLineDeg(a - 90) : normLineDeg(a);
}

/**
 * Calibration offset suggested by the phone's orientation sensor.
 * From DeviceOrientationEvent beta/gamma we take the world "up" vector in
 * device coordinates: up = (−cosβ·sinγ, sinβ, cosβ·cosγ). Its angle in the
 * screen plane is the roll of the phone (positive = phone rotated counter-
 * clockwise), which makes a real horizontal appear rotated CLOCKWISE in the
 * photo by the same amount → that is exactly Calibration_Deg.
 * Works without gimbal lock when the phone is upright (β ≈ 90°).
 */
export function rollFromOrientation(betaDeg, gammaDeg) {
  const b = betaDeg / RAD, g = gammaDeg / RAD;
  const ux = -Math.cos(b) * Math.sin(g);
  const uy = Math.sin(b);
  return Math.atan2(ux, uy) * RAD;
}

/** Plain-language interpretation of a calibrated APT value. */
export function interpretAPT(apt) {
  if (!Number.isFinite(apt)) return '—';
  if (Math.abs(apt) < 0.005) return 'Neutral (ASIS and PSIS level)';
  return apt > 0
    ? 'Anterior pelvic tilt (ASIS lower than PSIS)'
    : 'Posterior pelvic tilt (ASIS higher than PSIS)';
}

/**
 * Compute every clinical output from raw marker points.
 * @returns object with raw + calibrated points and all angles (full precision)
 */
export function computeAll({ markers, calDeg, width, height, side, knee }) {
  const raw = { ASIS: markers.ASIS, PSIS: markers.PSIS, GT: markers.GT };
  if (!raw.ASIS || !raw.PSIS || !raw.GT) return null;
  const extra = knee ? { KNEE: knee } : {};
  const cal = calibratePoints({ ...raw, ...extra }, calDeg, width, height);
  const out = {
    raw, cal,
    rawAPT: computeAPT(raw.ASIS, raw.PSIS),
    apt: computeAPT(cal.ASIS, cal.PSIS),
    femurIncl: knee ? femurInclination(cal.GT, cal.KNEE, side) : NaN,
  };
  out.aptInteger = Math.round(out.apt);
  out.interpretation = interpretAPT(out.apt);
  return out;
}


/**
 * Frontal-plane alignment (ASIS horizontal alignment from a front photo, PSIS horizontal
 * alignment from a back photo): angle of the line joining the right and left sticker
 * from TRUE horizontal (after the same level correction as APT).
 *
 *   deg = atan2( y'_L − y'_R , | x'_R − x'_L | ) × 180/π
 *
 * y grows downward, so deg > 0 means the RIGHT landmark is higher; deg < 0 the LEFT is higher.
 */
export function computeAlignment(R, L) {
  return Math.atan2(L.y - R.y, Math.abs(R.x - L.x)) * RAD;
}

export function higherSide(deg) {
  if (!Number.isFinite(deg)) return '';
  if (Math.abs(deg) < 0.005) return 'Level';
  return deg > 0 ? 'Right' : 'Left';
}

export function computeAlign({ markers, calDeg, width, height }) {
  const raw = { R: markers.R, L: markers.L };
  if (!raw.R || !raw.L) return null;
  const cal = calibratePoints(raw, calDeg, width, height);
  const deg = computeAlignment(cal.R, cal.L);
  const side = higherSide(deg);
  return {
    raw, cal, deg, rawDeg: computeAlignment(raw.R, raw.L), abs: Math.abs(deg), higher: side,
    interpretation: side === 'Level' ? 'Level' : `${side} side higher`,
  };
}
