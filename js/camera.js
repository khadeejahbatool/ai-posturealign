/**
 * camera.js — in-app capture with a level guide, and gallery upload with EXIF fix.
 * Everything stays in the page (canvas). Nothing is sent over the network.
 */

import { rollFromOrientation } from './geometry.js';

const MAX_PIXELS = 25e6; // protect low-memory phones (≈100 MB RGBA); larger photos are scaled down and noted

let stream = null;
let orientationHandler = null;
let lastRoll = null, lastBeta = null;

export async function startCamera(video) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('Camera API not available. Open the app over HTTPS (or localhost) in Chrome.');
  }
  stopCamera();
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 4096 }, height: { ideal: 4096 } },
    });
  } catch (e) {
    if (e.name === 'NotAllowedError' || e.name === 'SecurityError') {
      throw new Error('Camera permission denied. Allow camera access in Chrome site settings, or use Gallery upload.');
    }
    if (e.name === 'NotFoundError' || e.name === 'OverconstrainedError') throw new Error('No suitable camera found on this device.');
    throw new Error('Could not start the camera: ' + e.message);
  }
  // Ask the track for its maximum resolution if the browser supports it.
  const track = stream.getVideoTracks()[0];
  try {
    const caps = track.getCapabilities ? track.getCapabilities() : null;
    if (caps && caps.width && caps.height) {
      await track.applyConstraints({ width: { ideal: caps.width.max }, height: { ideal: caps.height.max } });
    }
  } catch { /* keep current resolution */ }
  video.srcObject = stream;
  video.setAttribute('playsinline', '');
  video.muted = true;
  await video.play();
  return track.getSettings ? track.getSettings() : {};
}

export function stopCamera() {
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
}

/**
 * Level guide: calls cb(rollDeg, betaDeg) using the device orientation sensor.
 * rollDeg is the suggested Calibration_Deg (positive = phone rotated counter-clockwise,
 * which tilts a real horizontal clockwise in the photo).
 */
/**
 * iPhone/iPad: motion-sensor permission may ONLY be requested directly inside a tap (before any
 * `await`), otherwise iOS refuses silently. Call this first thing in the tap handler.
 * Returns a promise of true (allowed / not needed) or false.
 */
let motionPerm = null;
export function requestMotionPermission() {
  if (typeof DeviceOrientationEvent === 'undefined') return Promise.resolve(false);
  if (typeof DeviceOrientationEvent.requestPermission !== 'function') return Promise.resolve(true);
  motionPerm = DeviceOrientationEvent.requestPermission().then(r => r === 'granted').catch(() => false);
  return motionPerm;
}

export async function startLevel(cb, permission) {
  stopLevel();
  if (typeof DeviceOrientationEvent === 'undefined') { cb(null, null); return false; }
  if (typeof DeviceOrientationEvent.requestPermission === 'function') {
    const ok = await (permission || motionPerm || Promise.resolve(false));
    if (!ok) { cb(null, null); return false; }
  }
  orientationHandler = (e) => {
    if (e.beta === null || e.gamma === null) { cb(null, null); return; }
    lastRoll = rollFromOrientation(e.beta, e.gamma);
    lastBeta = e.beta;
    cb(lastRoll, lastBeta);
  };
  window.addEventListener('deviceorientation', orientationHandler);
  return true;
}

export function stopLevel() {
  if (orientationHandler) window.removeEventListener('deviceorientation', orientationHandler);
  orientationHandler = null;
}

export function currentRoll() { return lastRoll; }

/**
 * Freeze the current frame at full resolution. Uses ImageCapture.takePhoto() when it
 * returns a photo in the same orientation as the preview (true still-photo resolution),
 * otherwise the full-resolution video frame.
 */
export async function captureFrame(video) {
  const roll = lastRoll;
  const vw = video.videoWidth, vh = video.videoHeight;
  let canvas = null;
  const track = stream && stream.getVideoTracks()[0];
  if (track && 'ImageCapture' in window) {
    try {
      const ic = new window.ImageCapture(track);
      const blob = await withTimeout(ic.takePhoto(), 5000);
      const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
      const samePortrait = (bmp.width > bmp.height) === (vw > vh);
      if (samePortrait && bmp.width * bmp.height > vw * vh) canvas = bitmapToCanvas(bmp);
      bmp.close && bmp.close();
    } catch { /* fall back to video frame */ }
  }
  if (!canvas) {
    canvas = document.createElement('canvas');
    canvas.width = vw; canvas.height = vh;
    canvas.getContext('2d').drawImage(video, 0, 0, vw, vh);
  }
  return { canvas: limitSize(canvas).canvas, roll };
}

function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
}

function bitmapToCanvas(bmp) {
  const c = document.createElement('canvas');
  c.width = bmp.width; c.height = bmp.height;
  c.getContext('2d').drawImage(bmp, 0, 0);
  return c;
}

function limitSize(canvas) {
  const px = canvas.width * canvas.height;
  if (px <= MAX_PIXELS) return { canvas, scaled: 1 };
  const s = Math.sqrt(MAX_PIXELS / px);
  const c = document.createElement('canvas');
  c.width = Math.round(canvas.width * s); c.height = Math.round(canvas.height * s);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, c.width, c.height);
  return { canvas: c, scaled: s };
}

/* ------------------------------------------------------------------------ */
/* Gallery upload + EXIF orientation                                          */
/* ------------------------------------------------------------------------ */

/** Read the EXIF Orientation tag (1–8) from a JPEG ArrayBuffer; 1 if absent. */
export function readExifOrientation(buf) {
  const v = new DataView(buf);
  if (v.byteLength < 4 || v.getUint16(0) !== 0xFFD8) return 1;
  let off = 2;
  while (off + 4 < v.byteLength) {
    const marker = v.getUint16(off);
    if ((marker & 0xFF00) !== 0xFF00) return 1;
    const len = v.getUint16(off + 2);
    if (marker === 0xFFE1 && v.getUint32(off + 4) === 0x45786966) { // "Exif"
      const t = off + 10; // TIFF header
      const le = v.getUint16(t) === 0x4949;
      const ifd = t + v.getUint32(t + 4, le);
      const n = v.getUint16(ifd, le);
      for (let i = 0; i < n; i++) {
        const e = ifd + 2 + i * 12;
        if (e + 12 > v.byteLength) break;
        if (v.getUint16(e, le) === 0x0112) return v.getUint16(e + 8, le) || 1;
      }
      return 1;
    }
    if (marker === 0xFFDA) return 1; // start of scan — no EXIF
    off += 2 + len;
  }
  return 1;
}

/** Insert an EXIF APP1 segment containing only an Orientation tag into a JPEG. */
export function withExifOrientation(jpegBuf, orientation) {
  const exif = new Uint8Array([
    0xFF, 0xE1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // APP1, len 34, "Exif\0\0"
    0x4D, 0x4D, 0x00, 0x2A, 0x00, 0x00, 0x00, 0x08,             // TIFF big-endian, IFD at 8
    0x00, 0x01,                                                 // 1 entry
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00, // Orientation SHORT
    0x00, 0x00, 0x00, 0x00,                                     // next IFD = 0
  ]);
  const src = new Uint8Array(jpegBuf);
  const out = new Uint8Array(src.length + exif.length);
  out.set(src.subarray(0, 2), 0);
  out.set(exif, 2);
  out.set(src.subarray(2), 2 + exif.length);
  return out.buffer;
}

let autoOrientCache = null;
/**
 * Does this browser already apply EXIF orientation when decoding? Determined once
 * by decoding a 2×1 JPEG tagged Orientation=6 (90° CW) built on the fly.
 */
export async function browserAppliesExif() {
  if (autoOrientCache !== null) return autoOrientCache;
  try {
    const c = document.createElement('canvas'); c.width = 2; c.height = 1;
    c.getContext('2d').fillRect(0, 0, 2, 1);
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.9));
    const tagged = new Blob([withExifOrientation(await blob.arrayBuffer(), 6)], { type: 'image/jpeg' });
    const bmp = await createImageBitmap(tagged, { imageOrientation: 'from-image' });
    autoOrientCache = bmp.height === 2 && bmp.width === 1;
    bmp.close && bmp.close();
  } catch { autoOrientCache = false; }
  return autoOrientCache;
}

/** Draw a raw (un-oriented) bitmap applying EXIF orientation 1–8. */
export function applyOrientation(bmp, o) {
  const w = bmp.width, h = bmp.height;
  const swap = o >= 5 && o <= 8;
  const c = document.createElement('canvas');
  c.width = swap ? h : w; c.height = swap ? w : h;
  const ctx = c.getContext('2d');
  switch (o) {
    case 2: ctx.transform(-1, 0, 0, 1, w, 0); break;
    case 3: ctx.transform(-1, 0, 0, -1, w, h); break;
    case 4: ctx.transform(1, 0, 0, -1, 0, h); break;
    case 5: ctx.transform(0, 1, 1, 0, 0, 0); break;
    case 6: ctx.transform(0, 1, -1, 0, h, 0); break;
    case 7: ctx.transform(0, -1, -1, 0, h, w); break;
    case 8: ctx.transform(0, -1, 1, 0, 0, w); break;
    default: break;
  }
  ctx.drawImage(bmp, 0, 0);
  return c;
}

/** Decode an uploaded image File into an upright, full-resolution canvas. */
export async function loadImageFile(file) {
  if (!file || !/^image\//.test(file.type || 'image/')) throw new Error('Please choose an image file.');
  const buf = await file.arrayBuffer();
  const orientation = readExifOrientation(buf);
  const auto = await browserAppliesExif();
  let canvas;
  try {
    if (auto || orientation === 1) {
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      canvas = bitmapToCanvas(bmp); bmp.close && bmp.close();
    } else {
      // Browser ignores EXIF → decode raw pixels and rotate/flip ourselves.
      const bmp = await createImageBitmap(file);
      canvas = applyOrientation(bmp, orientation); bmp.close && bmp.close();
    }
  } catch {
    // Fallback for formats createImageBitmap cannot read: <img> (applies EXIF in modern browsers)
    canvas = await new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight; c.getContext('2d').drawImage(img, 0, 0); URL.revokeObjectURL(url); resolve(c); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('This image format cannot be decoded by the browser.')); };
      img.src = url;
    });
  }
  const lim = limitSize(canvas);
  return { canvas: lim.canvas, orientation, exifAppliedBy: auto ? 'browser' : (orientation === 1 ? 'none needed' : 'app'), scaled: lim.scaled, name: file.name };
}
