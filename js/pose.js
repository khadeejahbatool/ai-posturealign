/**
 * pose.js — deep-learning pose estimation (MediaPipe Pose Landmarker / BlazePose GHUM).
 *
 * Responsibilities
 *   • load the vendored model + WASM (never a CDN), GPU delegate with CPU fallback
 *   • run inference in IMAGE mode with segmentation masks enabled
 *   • build the binary person mask (threshold + dilation)   → background removal
 *   • compute the AI pelvic Region of Interest               → where to look for stickers
 *   • estimate the facing direction                          → Side-selection check
 *
 * The pose model NEVER decides final marker coordinates; see markers.js.
 */

import { dist, anteriorSign } from './geometry.js';
import { dilate } from './markers.js';

export const LM = {
  NOSE: 0, L_SHOULDER: 11, R_SHOULDER: 12, L_HIP: 23, R_HIP: 24, L_KNEE: 25, R_KNEE: 26,
  L_HEEL: 29, R_HEEL: 30, L_FOOT: 31, R_FOOT: 32,
};

export const MODELS = {
  full: { file: 'models/pose_landmarker_full.task', name: 'BlazePose GHUM – pose_landmarker_full (float16)' },
  heavy: { file: 'models/pose_landmarker_heavy.task', name: 'BlazePose GHUM – pose_landmarker_heavy (float16)' },
};
export const TASKS_VISION_VERSION = '1.2.3';
const MAX_INFER_SIDE = 1280; // long side fed to the network (landmarks are normalised → mapped back to full-res)

let landmarker = null;
let loaded = { variant: null, delegate: null, modelName: null, loadMs: 0 };
let visionModule = null;

/** Lazily import the vendored tasks-vision bundle. */
async function vision() {
  if (!visionModule) visionModule = await import('../vendor/vision_bundle.mjs');
  return visionModule;
}

let fileset = null;
let modelBuf = null;

const OPTIONS = {
  runningMode: 'IMAGE',
  numPoses: 1,
  minPoseDetectionConfidence: 0.4,
  minPosePresenceConfidence: 0.4,
  minTrackingConfidence: 0.4,
  outputSegmentationMasks: true,
};

async function createLandmarker(delegate) {
  const { PoseLandmarker } = await vision();
  return PoseLandmarker.createFromOptions(fileset, { ...OPTIONS, baseOptions: { modelAssetBuffer: modelBuf, delegate } });
}

/** Switch the current model to the CPU delegate (after a GPU failure). */
async function switchToCPU(reason) {
  console.warn('Switching pose model to CPU delegate:', reason);
  try { landmarker.close(); } catch { /* ignore */ }
  landmarker = await createLandmarker('CPU');
  loaded = { ...loaded, delegate: 'CPU', cpuReason: reason };
}

/**
 * Create (or reuse) the PoseLandmarker. GPU (WebGL2) first, CPU (WASM/XNNPACK) fallback.
 * @param {'full'|'heavy'} variant
 * @returns {{variant, delegate, modelName, loadMs, warning?}}
 */
export async function initPose(variant = 'full') {
  if (landmarker && loaded.variant === variant) return loaded;
  if (landmarker) { try { landmarker.close(); } catch { /* ignore */ } landmarker = null; }
  const t0 = performance.now();
  await vision();
  fileset = fileset || await loadFileset();

  let warning = null;
  let model = MODELS[variant] || MODELS.full;
  try {
    modelBuf = await fetchModel(model.file);
  } catch (e) {
    // If the heavy model was not fetched at build time (or is not cached offline), use the full model.
    if (variant !== 'heavy') throw e;
    warning = 'Heavy model not available (run scripts/fetch-vendor.sh --heavy, and load it once while online) — using the full model.';
    model = MODELS.full; variant = 'full';
    modelBuf = await fetchModel(model.file);
  }

  let delegate = 'GPU';
  try {
    if (!hasWebGL2()) throw new Error('WebGL2 unavailable');
    landmarker = await createLandmarker('GPU');
  } catch (e) {
    console.warn('GPU delegate failed, falling back to CPU:', e);
    delegate = 'CPU';
    landmarker = await createLandmarker('CPU');
  }
  loaded = { variant, delegate, modelName: model.name, loadMs: performance.now() - t0, warning };
  return loaded;
}

/**
 * WASM fileset. The 14 MB MediaPipe engine is stored gzip-compressed (≈ 4 MB) so every file of
 * the app stays below static-host per-file upload limits (Netlify: 10 MB). It is decompressed
 * in the browser (DecompressionStream) and handed to MediaPipe as a local blob: URL.
 * If a host already decoded the gzip (Content-Encoding), the bytes are used as they are.
 */
async function loadFileset() {
  const base = new URL('../vendor/wasm/', import.meta.url).href;
  let res = await fetch(base + 'vision_wasm_internal.wasm.gz').catch(() => null);
  // Android app packages unpack .gz assets at build time → the plain .wasm is inside the app instead
  if (!res || !res.ok) res = await fetch(base + 'vision_wasm_internal.wasm').catch(() => null);
  if (!res || !res.ok) throw new Error('AI engine file missing (vendor/wasm/vision_wasm_internal.wasm.gz). Run scripts/fetch-vendor.sh before deploying.');
  let bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  if (!(bytes[0] === 0x00 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d)) throw new Error('AI engine file is corrupted.');
  const wasmUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/wasm' }));
  return { wasmLoaderPath: base + 'vision_wasm_internal.js', wasmBinaryPath: wasmUrl };
}

async function fetchModel(path) {
  const r = await fetch(path);
  if (!r.ok) throw new Error(`AI model file not found (${path}). Run scripts/fetch-vendor.sh before deploying.`);
  return new Uint8Array(await r.arrayBuffer());
}

function hasWebGL2() {
  try { return !!document.createElement('canvas').getContext('webgl2'); } catch { return false; }
}

export function poseInfo() { return { ...loaded, version: TASKS_VISION_VERSION }; }

/**
 * Run the pose model on a full-resolution canvas.
 * Returns landmarks in FULL-RES pixel coordinates plus the person-probability mask.
 * GPU safety net: if GPU inference throws, or returns a person with an all-zero
 * segmentation mask (a WebGL read-back problem seen on some GPUs/drivers), the model
 * is rebuilt on the CPU delegate and the image is processed again.
 */
export async function runPose(srcCanvas, allowRetry = true) {
  if (!landmarker) throw new Error('Pose model not loaded');
  const W = srcCanvas.width, H = srcCanvas.height;
  const s = Math.min(1, MAX_INFER_SIDE / Math.max(W, H));
  // Width/height must be multiples of 4: the MediaPipe CPU (XNNPACK) path aborts on other
  // widths (e.g. 585 or 586 px — "Check failed: 1 == ChannelSize()"). Landmarks are normalised,
  // so the ≤ 0.5 % resize does not affect full-resolution coordinates.
  const iw = Math.max(4, Math.round((W * s) / 4) * 4), ih = Math.max(4, Math.round((H * s) / 4) * 4);
  const inp = document.createElement('canvas');
  inp.width = iw; inp.height = ih;
  const ictx = inp.getContext('2d');
  ictx.imageSmoothingQuality = 'high';
  ictx.drawImage(srcCanvas, 0, 0, iw, ih);

  let out = null;
  const t0 = performance.now();
  try {
    landmarker.detect(inp, (res) => {
      const lms = res.landmarks && res.landmarks[0];
      let mask = null;
      if (res.segmentationMasks && res.segmentationMasks[0]) {
        const m = res.segmentationMasks[0];
        mask = { width: m.width, height: m.height, data: m.getAsFloat32Array().slice() };
      }
      out = { lms: lms ? lms.map(p => ({ ...p })) : null, mask };
    });
  } catch (e) {
    if (allowRetry && loaded.delegate === 'GPU') { await switchToCPU('GPU inference error: ' + e.message); return runPose(srcCanvas, false); }
    throw e;
  }
  if (allowRetry && loaded.delegate === 'GPU' && out && out.lms && out.mask && maxOf(out.mask.data) === 0) {
    await switchToCPU('GPU returned an empty segmentation mask');
    return runPose(srcCanvas, false);
  }
  const inferenceMs = performance.now() - t0;
  if (!out || !out.lms) return { found: false, inferenceMs, delegate: loaded.delegate };

  // Older tasks-vision builds report visibility = 0 for every landmark; treat that as "unknown" (1).
  const visKnown = out.lms.some(p => (p.visibility || 0) > 0);
  const landmarks = out.lms.map(p => ({ x: p.x * W, y: p.y * H, z: p.z, visibility: visKnown ? p.visibility : 1 }));
  return { found: true, landmarks, mask: out.mask, inferenceMs, delegate: loaded.delegate, cpuReason: loaded.cpuReason, inputSize: [iw, ih] };
}

function maxOf(a) { let m = 0; for (let i = 0; i < a.length; i++) if (a[i] > m) m = a[i]; return m; }

/**
 * Binary person mask from the segmentation probability map:
 * threshold (default 0.5) then dilate so stickers on the body outline survive.
 * @param dilatePx dilation radius expressed in FULL-RES pixels
 */
export function buildPersonMask(mask, imgW, imgH, threshold = 0.5, dilatePx = 12) {
  const { width, height, data } = mask;
  let bin = new Uint8Array(width * height);
  let on = 0;
  for (let i = 0; i < bin.length; i++) if (data[i] >= threshold) { bin[i] = 1; on++; }
  const sx = width / imgW, sy = height / imgH;
  const r = Math.max(1, Math.round(dilatePx * sx));
  bin = dilate(bin, width, height, r);
  return { width, height, data: bin, sx, sy, coverage: on / bin.length };
}

/** Semi-transparent overlay canvas (mask resolution) for the viewer. */
export function maskToCanvas(pm, rgba = [0, 140, 255, 90]) {
  const c = document.createElement('canvas');
  c.width = pm.width; c.height = pm.height;
  const ctx = c.getContext('2d');
  const id = ctx.createImageData(pm.width, pm.height);
  for (let i = 0; i < pm.data.length; i++) {
    if (!pm.data[i]) continue;
    id.data[i * 4] = rgba[0]; id.data[i * 4 + 1] = rgba[1]; id.data[i * 4 + 2] = rgba[2]; id.data[i * 4 + 3] = rgba[3];
  }
  ctx.putImageData(id, 0, 0);
  return c;
}

/**
 * AI pelvic ROI centred on the ipsilateral hip landmark.
 *   L = |hip − knee| (fallback: |shoulder − hip| × 0.9)
 *   box 1.6L × 1.4L, shifted up by 0.25L, clamped to the image.
 */
export function computeROI(lms, side, W, H, minVis = 0.5) {
  let hipIdx = side === 'R' ? LM.R_HIP : LM.L_HIP;
  const other = hipIdx === LM.L_HIP ? LM.R_HIP : LM.L_HIP;
  let swapped = false;
  if (lms[hipIdx].visibility < minVis && lms[other].visibility > lms[hipIdx].visibility) { hipIdx = other; swapped = true; }
  const left = hipIdx === LM.L_HIP;
  const hip = lms[hipIdx];
  const knee = lms[left ? LM.L_KNEE : LM.R_KNEE];
  const shoulder = lms[left ? LM.L_SHOULDER : LM.R_SHOULDER];
  let L = dist(hip, knee), Lsource = 'hip–knee';
  if (!(L > 10) || knee.visibility < 0.3) {
    L = dist(shoulder, hip) * 0.9; Lsource = 'shoulder–hip × 0.9';
  }
  const bw = 1.6 * L, bh = 1.4 * L;
  const cx = hip.x, cy = hip.y - 0.25 * L;
  let x0 = Math.max(0, cx - bw / 2), y0 = Math.max(0, cy - bh / 2);
  let x1 = Math.min(W, cx + bw / 2), y1 = Math.min(H, cy + bh / 2);
  return {
    roi: { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) },
    hipIdx, kneeIdx: left ? LM.L_KNEE : LM.R_KNEE, hip: { x: hip.x, y: hip.y }, knee: { x: knee.x, y: knee.y },
    L, Lsource, swapped,
    vis: { hip: hip.visibility, knee: knee.visibility, otherHip: lms[other].visibility },
  };
}

/**
 * Facing direction from landmarks: nose vs hips, and toes (foot index) vs heels.
 * Returns 'L' if the patient's anterior is on the image left (→ Left Lateral),
 * 'R' if on the image right, or null if undetermined.
 */
export function estimateFacing(lms, L) {
  const votes = [];
  const hipMid = { x: (lms[LM.L_HIP].x + lms[LM.R_HIP].x) / 2 };
  const nose = lms[LM.NOSE];
  const thr = 0.03 * (L || 100);
  if (nose.visibility > 0.3 && Math.abs(nose.x - hipMid.x) > thr) votes.push({ src: 'nose vs hip', dir: Math.sign(nose.x - hipMid.x), w: nose.visibility });
  for (const [heel, toe, name] of [[LM.L_HEEL, LM.L_FOOT, 'left foot'], [LM.R_HEEL, LM.R_FOOT, 'right foot']]) {
    const h = lms[heel], t = lms[toe];
    const v = Math.min(h.visibility, t.visibility);
    if (v > 0.3 && Math.abs(t.x - h.x) > thr * 0.5) votes.push({ src: name + ' toe vs heel', dir: Math.sign(t.x - h.x), w: v * 1.2 });
  }
  const sum = votes.reduce((s, v) => s + v.dir * v.w, 0);
  const total = votes.reduce((s, v) => s + v.w, 0);
  if (!votes.length || Math.abs(sum) < 0.25 * total) return { facing: null, votes };
  return { facing: sum < 0 ? 'L' : 'R', votes, certainty: Math.abs(sum) / total };
}

export { anteriorSign };
