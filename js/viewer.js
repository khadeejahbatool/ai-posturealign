/**
 * viewer.js — touch image viewer used by Review and Calibration screens.
 *   • pinch-to-zoom, two-finger pan (one-finger pan on empty space), double-tap zoom, wheel zoom
 *   • draggable handles with ≥ 44 px touch targets
 *   • magnifier loupe above the finger while dragging
 *   • long-press on empty space → callback (used for "Place ASIS / PSIS / GT here")
 * All handle coordinates are in ORIGINAL image pixels.
 */

const HIT_RADIUS = 30;   // CSS px → 60 px touch target
const LONG_PRESS_MS = 550;
const MOVE_TOL = 9;

export class Viewer {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.opts = opts;
    this.img = null;
    this.handles = [];
    this.scale = 1; this.tx = 0; this.ty = 0; // screen(CSS px) = img * scale + t
    this.minScale = 0.05; this.maxScale = 40;
    this.pointers = new Map();
    this.drag = null; this.pinch = null; this.pan = null;
    this.loupe = null;
    this.lastTap = null;
    this.longTimer = null;
    this.needsFit = true;
    this.dpr = Math.max(1, window.devicePixelRatio || 1);
    this._raf = 0;

    canvas.style.touchAction = 'none';
    canvas.addEventListener('pointerdown', e => this._down(e));
    canvas.addEventListener('pointermove', e => this._move(e));
    canvas.addEventListener('pointerup', e => this._up(e));
    canvas.addEventListener('pointercancel', e => this._up(e, true));
    canvas.addEventListener('wheel', e => {
      e.preventDefault();
      const p = this._pt(e);
      this.zoomAt(Math.exp(-e.deltaY * 0.0015), p.x, p.y);
    }, { passive: false });
    canvas.addEventListener('contextmenu', e => e.preventDefault());
    this._ro = new ResizeObserver(() => this._resize());
    this._ro.observe(canvas);
  }

  setImage(img) { this.img = img; this.needsFit = true; this._resize(); }
  setHandles(h) { this.handles = h; this.requestRender(); }

  _resize() {
    const r = this.canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    this.dpr = Math.max(1, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(r.width * this.dpr);
    this.canvas.height = Math.round(r.height * this.dpr);
    this.cssW = r.width; this.cssH = r.height;
    if (this.needsFit && this.img) { this.fit(); this.needsFit = false; }
    this.requestRender();
  }

  fit() {
    if (!this.img || !this.cssW) return;
    const s = Math.min(this.cssW / this.img.width, this.cssH / this.img.height) * 0.98;
    this.scale = s;
    this.minScale = s * 0.5;
    this.tx = (this.cssW - this.img.width * s) / 2;
    this.ty = (this.cssH - this.img.height * s) / 2;
    this.requestRender();
  }

  /** Fit an image-space rectangle (e.g. the AI pelvic ROI) into the view. */
  fitRect(r, margin = 1.15) {
    if (!this.img || !this.cssW) return;
    const s = Math.min(this.cssW / (r.w * margin), this.cssH / (r.h * margin));
    this.minScale = Math.min(this.cssW / this.img.width, this.cssH / this.img.height) * 0.5;
    this.focus({ x: r.x + r.w / 2, y: r.y + r.h / 2 }, Math.min(this.maxScale, s));
  }

  /** Zoom keeping screen point (sx,sy) fixed. */
  zoomAt(f, sx, sy) {
    const ns = Math.min(this.maxScale, Math.max(this.minScale, this.scale * f));
    const ix = (sx - this.tx) / this.scale, iy = (sy - this.ty) / this.scale;
    this.scale = ns;
    this.tx = sx - ix * ns; this.ty = sy - iy * ns;
    this.requestRender();
  }
  zoomBy(f) { this.zoomAt(f, this.cssW / 2, this.cssH / 2); }

  /** Centre the view on an image point at a given magnification. */
  focus(p, scale) {
    this.scale = scale || this.scale;
    this.tx = this.cssW / 2 - p.x * this.scale;
    this.ty = this.cssH / 2 - p.y * this.scale;
    this.requestRender();
  }

  toScreen(p) { return { x: p.x * this.scale + this.tx, y: p.y * this.scale + this.ty }; }
  toImage(p) { return { x: (p.x - this.tx) / this.scale, y: (p.y - this.ty) / this.scale }; }

  _pt(e) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  _hit(p) {
    let best = null, bd = HIT_RADIUS;
    for (const h of this.handles) {
      if (!h.draggable) continue;
      const s = this.toScreen(h);
      const d = Math.hypot(s.x - p.x, s.y - p.y);
      if (d <= bd) { bd = d; best = h; }
    }
    return best;
  }

  _down(e) {
    this.canvas.setPointerCapture(e.pointerId);
    const p = this._pt(e);
    this.pointers.set(e.pointerId, p);
    if (this.pointers.size === 1) {
      const h = this._hit(p);
      if (h) {
        const s = this.toScreen(h);
        this.drag = { id: h.id, dx: s.x - p.x, dy: s.y - p.y, moved: false };
        this.loupe = { x: s.x, y: s.y, id: h.id };
        this.opts.onDragStart && this.opts.onDragStart(h.id);
      } else {
        this.pan = { start: p, tx: this.tx, ty: this.ty, moved: false, t: performance.now() };
        clearTimeout(this.longTimer);
        this.longTimer = setTimeout(() => {
          if (this.pan && !this.pan.moved && this.pointers.size === 1) {
            this.pan.longFired = true;
            if (navigator.vibrate) navigator.vibrate(20);
            this.opts.onLongPress && this.opts.onLongPress(this.toImage(p), p);
          }
        }, LONG_PRESS_MS);
      }
    } else if (this.pointers.size === 2) {
      clearTimeout(this.longTimer);
      if (this.drag) { this._endDrag(); }
      this.pan = null;
      const [a, b] = [...this.pointers.values()];
      this.pinch = {
        d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, s0: this.scale,
        m0: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, tx0: this.tx, ty0: this.ty,
      };
    }
    this.requestRender();
  }

  _move(e) {
    if (!this.pointers.has(e.pointerId)) return;
    const p = this._pt(e);
    this.pointers.set(e.pointerId, p);
    if (this.pinch && this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const ns = Math.min(this.maxScale, Math.max(this.minScale, this.pinch.s0 * d / this.pinch.d0));
      // image point under the initial midpoint follows the current midpoint (zoom + two-finger pan)
      const ix = (this.pinch.m0.x - this.pinch.tx0) / this.pinch.s0;
      const iy = (this.pinch.m0.y - this.pinch.ty0) / this.pinch.s0;
      this.scale = ns; this.tx = m.x - ix * ns; this.ty = m.y - iy * ns;
      this.requestRender();
    } else if (this.drag) {
      const ip = this.toImage({ x: p.x + this.drag.dx, y: p.y + this.drag.dy });
      ip.x = Math.max(0, Math.min(this.img.width, ip.x));
      ip.y = Math.max(0, Math.min(this.img.height, ip.y));
      this.drag.moved = true;
      const s = this.toScreen(ip);
      this.loupe = { x: s.x, y: s.y, id: this.drag.id };
      this.opts.onDrag && this.opts.onDrag(this.drag.id, ip);
      this.requestRender();
    } else if (this.pan) {
      const dx = p.x - this.pan.start.x, dy = p.y - this.pan.start.y;
      if (!this.pan.moved && Math.hypot(dx, dy) > MOVE_TOL) { this.pan.moved = true; clearTimeout(this.longTimer); }
      if (this.pan.moved && !this.pan.longFired) { this.tx = this.pan.tx + dx; this.ty = this.pan.ty + dy; this.requestRender(); }
    }
  }

  _endDrag() {
    const d = this.drag;
    this.drag = null; this.loupe = null;
    if (d) this.opts.onDragEnd && this.opts.onDragEnd(d.id, d.moved);
    this.requestRender();
  }

  _up(e, cancelled) {
    const p = this._pt(e);
    this.pointers.delete(e.pointerId);
    clearTimeout(this.longTimer);
    if (this.drag) { this._endDrag(); return; }
    if (this.pinch) { if (this.pointers.size < 2) this.pinch = null; this.pan = null; return; }
    if (this.pan && !cancelled) {
      const tap = !this.pan.moved && !this.pan.longFired && performance.now() - this.pan.t < 350;
      if (tap) {
        const now = performance.now();
        if (this.lastTap && now - this.lastTap.t < 320 && Math.hypot(p.x - this.lastTap.x, p.y - this.lastTap.y) < 30) {
          this.lastTap = null;
          const fitScale = Math.min(this.cssW / this.img.width, this.cssH / this.img.height);
          if (this.scale > fitScale * 3.5) this.fit(); else this.zoomAt(2.5, p.x, p.y);
        } else {
          this.lastTap = { t: now, x: p.x, y: p.y };
          this.opts.onTap && this.opts.onTap(this.toImage(p), p);
        }
      }
    }
    this.pan = null;
  }

  requestRender() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; this.render(); });
  }

  /** Context transform so overlays can draw in image coordinates. */
  applyImageTransform(ctx) {
    ctx.setTransform(this.scale * this.dpr, 0, 0, this.scale * this.dpr, this.tx * this.dpr, this.ty * this.dpr);
  }

  render() {
    const { ctx, dpr } = this;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    if (!this.img) return;
    this.applyImageTransform(ctx);
    ctx.imageSmoothingEnabled = this.scale < 3;
    ctx.drawImage(this.img, 0, 0);
    // overlays in image coordinates (caller draws lines, ROI, mask, skeleton …)
    if (this.opts.drawOverlay) {
      ctx.save();
      this.opts.drawOverlay(ctx, this, { inLoupe: false });
      ctx.restore();
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    for (const h of this.handles) this._drawHandle(ctx, h);
    if (this.loupe) this._drawLoupe(ctx);
  }

  _drawHandle(ctx, h) {
    const s = this.toScreen(h);
    const active = this.drag && this.drag.id === h.id;
    ctx.save();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#000';
    ctx.globalAlpha = h.dim ? 0.55 : 1;
    // outer ring (visual size 15 px; touch radius is HIT_RADIUS)
    ctx.beginPath(); ctx.arc(s.x, s.y, active ? 18 : 15, 0, Math.PI * 2);
    ctx.fillStyle = h.color + '33'; ctx.fill();
    ctx.strokeStyle = h.color; ctx.lineWidth = 3; ctx.stroke();
    if (h.estimated) { ctx.setLineDash([4, 4]); ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(s.x, s.y, 20, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]); }
    // crosshair
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(s.x - 6, s.y); ctx.lineTo(s.x + 6, s.y); ctx.moveTo(s.x, s.y - 6); ctx.lineTo(s.x, s.y + 6); ctx.stroke();
    if (h.label) {
      ctx.font = '600 13px system-ui, sans-serif';
      const tw = ctx.measureText(h.label).width;
      // label placement: 'left' | 'right' | 'below' (default upper-right)
      const pos = h.labelPos || 'right';
      const lx = pos === 'left' ? s.x - 20 - (tw + 12) : pos === 'below' ? s.x - (tw + 12) / 2 : s.x + 20;
      const ly = pos === 'below' ? s.y + 22 : s.y - 26;
      ctx.fillStyle = h.color;
      roundRect(ctx, lx, ly, tw + 12, 20, 6); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.fillText(h.label, lx + 6, ly + 14.5);
    }
    ctx.restore();
  }

  _drawLoupe(ctx) {
    const R = 62, mag = 3;
    const { x, y } = this.loupe;
    let cy = y - 110;
    if (cy - R < 4) cy = y + 110;
    const cx = Math.min(this.cssW - R - 4, Math.max(R + 4, x));
    ctx.save();
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.closePath();
    ctx.fillStyle = '#111'; ctx.fill();
    ctx.clip();
    // image under the handle, magnified
    const s = this.scale * mag;
    const ip = this.toImage({ x, y });
    const dpr = this.dpr;
    ctx.setTransform(s * dpr, 0, 0, s * dpr, (cx - ip.x * s) * dpr, (cy - ip.y * s) * dpr);
    ctx.imageSmoothingEnabled = s < 3;
    ctx.drawImage(this.img, 0, 0);
    if (this.opts.drawOverlay) this.opts.drawOverlay(ctx, { scale: s, dpr, toScreen: q => ({ x: q.x * s + cx - ip.x * s, y: q.y * s + cy - ip.y * s }) }, { inLoupe: true });
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const h = this.handles.find(q => q.id === this.loupe.id);
    ctx.strokeStyle = h ? h.color : '#fff'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(cx - R, cy); ctx.lineTo(cx - 5, cy); ctx.moveTo(cx + 5, cy); ctx.lineTo(cx + R, cy);
    ctx.moveTo(cx, cy - R); ctx.lineTo(cx, cy - 5); ctx.moveTo(cx, cy + 5); ctx.lineTo(cx, cy + R); ctx.stroke();
    ctx.restore();
    ctx.save();
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.lineWidth = 3; ctx.strokeStyle = '#fff'; ctx.stroke();
    ctx.restore();
  }
}

export function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
