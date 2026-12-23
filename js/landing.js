// OpenCadX landing page behaviours.
//
// Everything here is defensive: the page must render fully with JS off
// (static blueprint fallbacks live in index.html), and every enhancement
// below degrades to those fallbacks rather than breaking the page.
//
// Contracts used by this script (ids/classes in index.html):
//   #landingPromptForm / #landingPrompt / #landingBuild — prompt strip
//   #heroGear — hero gear SVG is injected here (CSS rotates .gear-rotor)
//   #drawingGearTop / #drawingGearFront — drawing-panel gear projections
//   .stat-num[data-count] — count-up stats
//   .reveal — scroll-in reveals
//   .kernel-drawing[data-part] — gallery sheets (gear|flange|bracket|shell)
//   #galleryStatus — gallery live/fallback status line
//   #year — footer year

import { parsePrompt } from './prompt.js';

const REDUCED_MOTION =
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function escAttr(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function pt(cx, cy, r, a, sx, sy) {
  return [
    Math.round((cx + r * Math.cos(a) * sx) * 10) / 10,
    Math.round((cy + r * Math.sin(a) * sy) * 10) / 10,
  ];
}

/** Trapezoid-tooth gear outline path (4 points/tooth: root→tip→tip→root). */
function gearPathD(cx, cy, tipR, rootR, teeth, sx = 1, sy = 1) {
  const step = (2 * Math.PI) / teeth;
  const frac = [[0.10, rootR], [0.35, tipR], [0.65, tipR], [0.90, rootR]];
  const pts = [];
  for (let i = 0; i < teeth; i++) {
    for (const [f, r] of frac) {
      const [x, y] = pt(cx, cy, r, (i + f) * step, sx, sy);
      pts.push(x + ',' + y);
    }
  }
  return 'M' + pts.join('L') + 'Z';
}

/** Full gear blueprint SVG markup (outline, pitch circle, bore, lightening holes, centre marks). */
function gearSvgMarkup(opts) {
  const o = Object.assign(
    { cx: 200, cy: 200, size: 400, teeth: 24, tipR: 165, rootR: 140, boreR: 34, pitchR: 152, holes: 6, holeRingR: 98, holeR: 23, stretch: false },
    opts || {}
  );
  const sx = o.stretch ? 1.5 : 1;
  const sy = o.stretch ? 0.45 : 1;
  const w = o.size;
  const h = o.stretch ? 160 : o.size;
  const cy = o.stretch ? 80 : o.cy;
  const cx = o.stretch ? 110 : o.cx;
  const tipR = o.stretch ? 68 : o.tipR;
  const rootR = o.stretch ? 57 : o.rootR;
  const boreR = o.stretch ? 16 : o.boreR;
  let holes = '';
  if (!o.stretch && o.holes > 0) {
    for (let i = 0; i < o.holes; i++) {
      const a = (i / o.holes) * Math.PI * 2 + Math.PI / 6;
      const [x, y] = pt(cx, cy, o.holeRingR, a, 1, 1);
      holes += '<circle cx="' + x + '" cy="' + y + '" r="' + o.holeR + '" stroke-width="1.6"/>';
    }
  }
  const preserve = o.stretch ? ' preserveAspectRatio="none"' : '';
  return (
    '<svg class="gear-rotor" viewBox="0 0 ' + (o.stretch ? 220 : w) + ' ' + h + '"' + preserve +
    ' width="100%" height="100%" aria-hidden="true" focusable="false">' +
    '<g fill="none" stroke="#fff" stroke-linejoin="round" stroke-linecap="round">' +
    '<path stroke-width="2.5" d="' + gearPathD(cx, cy, tipR, rootR, o.teeth, sx, sy) + '"/>' +
    '<circle cx="' + cx + '" cy="' + cy + '" r="' + (o.stretch ? 62 : o.pitchR) + '" stroke-width="1.1" stroke-dasharray="7 6" opacity=".6"/>' +
    '<circle cx="' + cx + '" cy="' + cy + '" r="' + boreR + '" stroke-width="2"/>' +
    holes +
    '<path d="M' + cx + ' ' + (cy - (o.stretch ? 72 : Math.max(20, o.size / 2 - 8))) + 'v' + (o.stretch ? 144 : Math.max(40, o.size - 16)) +
    'M' + (cx - (o.stretch ? 96 : Math.max(20, o.size / 2 - 8))) + ' ' + cy + 'h' + (o.stretch ? 192 : Math.max(40, o.size - 16)) +
    '" stroke-width="1" stroke-dasharray="2 7" opacity=".55"/>' +
    '</g></svg>'
  );
}

/* ---------------- hero + drawing-panel gears ---------------- */

function injectGears() {
  try {
    const hero = document.getElementById('heroGear');
    if (hero) {
      hero.innerHTML = gearSvgMarkup({
        teeth: 24, tipR: 165, rootR: 140, boreR: 34, pitchR: 152, holes: 6, holeRingR: 98, holeR: 23,
      });
    }
  } catch { /* keep static fallback */ }

  try {
    const top = document.getElementById('drawingGearTop');
    if (top) {
      top.innerHTML = gearSvgMarkup({ teeth: 20, tipR: 68, rootR: 57, boreR: 16, pitchR: 62, holes: 0, stretch: false, cx: 110, cy: 80, size: 220 })
        .replace('viewBox="0 0 220 220"', 'viewBox="0 0 220 160"');
    }
  } catch { /* keep static fallback */ }

  try {
    const front = document.getElementById('drawingGearFront');
    if (front) {
      front.innerHTML = gearSvgMarkup({ teeth: 20, stretch: true });
    }
  } catch { /* keep static fallback */ }
}

/* ---------------- reveal on scroll ---------------- */

function initReveal() {
  const els = Array.from(document.querySelectorAll('.reveal'));
  if (!els.length) return;
  if (REDUCED_MOTION || typeof IntersectionObserver !== 'function') {
    els.forEach((el) => el.classList.add('is-visible'));
    return;
  }
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting) {
        e.target.classList.add('is-visible');
        io.unobserve(e.target);
      }
    }
  }, { threshold: 0.12, rootMargin: '0px 0px -40px 0px' });
  els.forEach((el) => io.observe(el));
}

/* ---------------- stat counters ---------------- */

function animateCount(el) {
  const target = Number(el.getAttribute('data-count'));
  if (!Number.isFinite(target)) return;
  if (REDUCED_MOTION || target <= 0) {
    el.textContent = String(target);
    return;
  }
  const dur = 1300;
  const start = performance.now();
  function tick(now) {
    const t = Math.min(1, (now - start) / dur);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = String(Math.round(target * eased));
    if (t < 1) requestAnimationFrame(tick);
    else el.textContent = String(target);
  }
  requestAnimationFrame(tick);
}

function initCounters() {
  const els = Array.from(document.querySelectorAll('.stat-num[data-count]'));
  if (!els.length) return;
  if (typeof IntersectionObserver !== 'function') {
    els.forEach(animateCount);
    return;
  }
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting) {
        animateCount(e.target);
        io.unobserve(e.target);
      }
    }
  }, { threshold: 0.4 });
  els.forEach((el) => io.observe(el));
}

/* ---------------- landing prompt strip ---------------- */

function initPromptStrip() {
  const form = document.getElementById('landingPromptForm');
  const input = document.getElementById('landingPrompt');
  if (!form || !input) return;
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const value = input.value.trim();
    const base = './workbench.html';
    window.location.href = value ? base + '?prompt=' + encodeURIComponent(value) : base;
  });
}

/* ---------------- gallery: kernel projections + fallbacks ---------------- */

const GALLERY_PARTS = {
  gear: {
    view: 'top',
    prompt: 'Create a spur gear profile: 20 teeth, 40mm pitch diameter, 15mm thick. Add a 10mm center bore.',
  },
  flange: {
    view: 'top',
    prompt: 'Create a flange 80mm diameter, 8mm thick, with a 30mm bore and six 6mm bolt holes on a 64mm bolt circle',
  },
  bracket: {
    view: 'iso',
    prompt: 'Create an L-shaped bracket. Vertical part is 60mm tall, 40mm wide, 5mm thick. Horizontal part is 50mm long, 40mm wide, 5mm thick. Add two 6mm mounting holes in the horizontal part, 10mm from each edge.',
  },
  shell: {
    view: 'iso',
    prompt: 'Create a rectangular shell, 150mm x 75mm x 10mm, 1.5mm wall thickness, open on one side, with a 12mm diameter camera cutout',
  },
};
const GALLERY_ORDER = ['gear', 'flange', 'bracket', 'shell'];
const GALLERY_TIMEOUT_MS = 12000;
const GALLERY_W = 320;
const GALLERY_H = 240;

function fallbackMarkup(part) {
  const stroke = '#fff';
  if (part === 'gear') {
    return (
      '<g fill="none" stroke="' + stroke + '" stroke-linejoin="round">' +
      '<path stroke-width="2" d="' + gearPathD(160, 120, 78, 66, 20) + '"/>' +
      '<circle cx="160" cy="120" r="72" stroke-width="1" stroke-dasharray="6 5" opacity=".6"/>' +
      '<circle cx="160" cy="120" r="14" stroke-width="1.8"/>' +
      '<path d="M160 28v184M68 120h184" stroke-width="1" stroke-dasharray="2 6" opacity=".55"/>' +
      '</g>'
    );
  }
  if (part === 'flange') {
    let bolts = '';
    for (let i = 0; i < 6; i++) {
      const a = Math.PI / 2 + i * (Math.PI * 2) / 6;
      const [x, y] = pt(160, 120, 64, a, 1, 1);
      bolts += '<circle cx="' + x + '" cy="' + y + '" r="8" stroke-width="1.6"/>';
    }
    return (
      '<g fill="none" stroke="' + stroke + '">' +
      '<circle cx="160" cy="120" r="84" stroke-width="2"/>' +
      '<circle cx="160" cy="120" r="64" stroke-width="1" stroke-dasharray="6 5" opacity=".65"/>' +
      '<circle cx="160" cy="120" r="30" stroke-width="1.8"/>' +
      bolts +
      '<path d="M160 12v216M52 120h216" stroke-width="1" stroke-dasharray="2 6" opacity=".55"/>' +
      '</g>'
    );
  }
  if (part === 'bracket') {
    return (
      '<g fill="none" stroke="' + stroke + '" stroke-linejoin="round">' +
      '<path stroke-width="2" d="M86 178 L196 178 L196 74 L106 74 L106 158 L86 158 Z"/>' +
      '<path stroke-width="1.4" d="M196 178 L222 158 L222 54 L196 74 M222 54 L106 54 L92 68 L106 74 M86 178 L112 158"/>' +
      '<circle cx="130" cy="168" r="6" stroke-width="1.6"/>' +
      '<circle cx="172" cy="168" r="6" stroke-width="1.6"/>' +
      '</g>'
    );
  }
  // shell
  return (
    '<g fill="none" stroke="' + stroke + '" stroke-linejoin="round">' +
    '<path stroke-width="2" d="M72 150 L196 150 L246 108 L122 108 Z"/>' +
    '<path stroke-width="1.8" d="M72 150 L72 92 L122 50 L246 50 L246 108 M246 50 L196 92 L196 150 M72 92 L196 92 L196 150"/>' +
    '<path stroke-width="1.4" stroke-dasharray="5 4" opacity=".75" d="M86 140 L190 140 L190 102 L86 102 Z"/>' +
    '<circle cx="216" cy="66" r="11" stroke-width="1.6"/>' +
    '</g>'
  );
}

function setCardFallback(svg) {
  const part = svg.getAttribute('data-part');
  try {
    svg.setAttribute('viewBox', '0 0 ' + GALLERY_W + ' ' + GALLERY_H);
    svg.innerHTML = fallbackMarkup(part);
    svg.setAttribute('data-kernel', 'fallback');
  } catch { /* leave static art untouched */ }
}

function pathMarkup(paths, extraAttrs) {
  let out = '';
  for (const p of paths || []) {
    if (typeof p !== 'string' || !p.trim()) continue;
    out += p.trim().startsWith('<')
      ? p
      : '<path d="' + escAttr(p) + '"' + (extraAttrs || '') + '/>';
  }
  return out;
}

function parseViewBox(vb) {
  const p = String(vb || '').trim().split(/[\s,]+/).map(Number).filter((n) => Number.isFinite(n));
  if (p.length >= 4 && p[2] > 0 && p[3] > 0) {
    return { x: p[0], y: p[1], w: Math.abs(p[2]), h: Math.abs(p[3]) };
  }
  return { x: -50, y: -50, w: 100, h: 100 };
}

function renderKernelView(svg, view) {
  const vb = parseViewBox(view && view.viewBox);
  const pad = 26;
  const s = Math.min((GALLERY_W - pad * 2) / vb.w, (GALLERY_H - pad * 2) / vb.h) || 1;
  const vx = vb.x + vb.w / 2;
  const vy = vb.y + vb.h / 2;
  const vis = pathMarkup(view.visible);
  const hid = pathMarkup(view.hidden);
  svg.setAttribute('viewBox', '0 0 ' + GALLERY_W + ' ' + GALLERY_H);
  svg.innerHTML =
    '<g transform="translate(' + (GALLERY_W / 2) + ' ' + (GALLERY_H / 2) + ') scale(' + s + ' ' + (-s) + ') translate(' + (-vx) + ' ' + (-vy) + ')">' +
    '<g fill="none" stroke="#f2ead9" stroke-width="' + (1.7 / s) + '" stroke-linecap="round" stroke-linejoin="round">' + vis + '</g>' +
    '<g fill="none" stroke="rgba(242,234,217,.45)" stroke-width="' + (1 / s) + '" stroke-dasharray="' + (5 / s) + ' ' + (4 / s) + '">' + hid + '</g>' +
    '</g>';
  svg.setAttribute('data-kernel', 'live');
}

function pickView(views, preferred) {
  if (!views || typeof views !== 'object') return null;
  const order = [];
  for (const name of [preferred, 'iso', 'top', 'front', 'right']) {
    if (name && !order.includes(name)) order.push(name);
  }
  for (const name of order) {
    const v = views[name];
    if (v && Array.isArray(v.visible) && v.visible.some((p) => typeof p === 'string' && p.trim())) return v;
  }
  return null;
}

function setGalleryStatus(text) {
  try {
    const el = document.getElementById('galleryStatus');
    if (el && text) el.textContent = text;
  } catch { /* noop */ }
}

async function initGallery() {
  const svgs = {};
  for (const part of GALLERY_ORDER) {
    const el = document.querySelector('.kernel-drawing[data-part="' + part + '"]');
    if (el) svgs[part] = el;
  }
  if (!Object.keys(svgs).length) return;

  const deadline = Date.now() + GALLERY_TIMEOUT_MS;
  let timedOut = false;
  let worker = null;
  let nextId = 0;
  const pending = new Map();
  const done = new Set();

  const deadlineTimer = setTimeout(() => {
    timedOut = true;
    for (const part of GALLERY_ORDER) {
      if (svgs[part] && !done.has(part)) {
        setCardFallback(svgs[part]);
        done.add(part);
      }
    }
    setGalleryStatus('Showing lightweight fallback drawings — open the workbench for the full kernel.');
    try { if (worker) worker.terminate(); } catch { /* noop */ }
    for (const [, p] of pending) { try { p.reject(new Error('gallery timeout')); } catch { /* noop */ } }
    pending.clear();
  }, GALLERY_TIMEOUT_MS);

  function remaining() { return Math.max(200, deadline - Date.now()); }

  function call(kind, payload) {
    return new Promise((resolve, reject) => {
      if (!worker || timedOut) { reject(new Error('kernel unavailable')); return; }
      const id = ++nextId;
      const timer = setTimeout(() => {
        if (pending.delete(id)) reject(new Error(kind + ' timed out'));
      }, remaining());
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try {
        worker.postMessage(Object.assign({ id, kind }, payload || {}));
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(e);
      }
    });
  }

  try {
    worker = new Worker(new URL('./kernel-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (ev) => {
      const data = (ev && ev.data) || {};
      const entry = pending.get(data.id);
      if (!entry) return;
      pending.delete(data.id);
      if (data.ok) entry.resolve(data);
      else entry.reject(new Error(String(data.error || 'kernel error')));
    };
    worker.onerror = () => {
      for (const [, p] of pending) { try { p.reject(new Error('worker error')); } catch { /* noop */ } }
      pending.clear();
    };

    await call('init', {});

    let live = 0;
    for (const part of GALLERY_ORDER) {
      if (timedOut) break;
      const svg = svgs[part];
      if (!svg) continue;
      const spec = GALLERY_PARTS[part];
      try {
        const parsed = parsePrompt(spec.prompt, []);
        const features = parsed && Array.isArray(parsed.features) ? parsed.features : [];
        if (!features.length) throw new Error('no features parsed');
        const res = await call('project', { features });
        const view = pickView(res && res.views, spec.view);
        if (!view) throw new Error('no projected paths');
        renderKernelView(svg, view);
        live++;
      } catch {
        if (!timedOut) setCardFallback(svg);
      } finally {
        done.add(part);
      }
    }
    if (!timedOut) {
      setGalleryStatus(live === GALLERY_ORDER.length
        ? 'Live kernel projections — drawn by OpenCascade in this tab.'
        : 'Some sheets use the lightweight fallback — open the workbench for the full kernel.');
    }
  } catch {
    for (const part of GALLERY_ORDER) {
      if (svgs[part] && !done.has(part)) {
        setCardFallback(svgs[part]);
        done.add(part);
      }
    }
    if (!timedOut) setGalleryStatus('Showing lightweight fallback drawings — open the workbench for the full kernel.');
  } finally {
    clearTimeout(deadlineTimer);
    try { if (worker) worker.terminate(); } catch { /* noop */ }
  }
}

function scheduleGallery() {
  if (typeof window === 'undefined') return;
  const run = () => {
    try { initGallery(); } catch { /* fallbacks already in markup */ }
  };
  if (document.readyState === 'complete') {
    if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run, { timeout: 4000 });
    else setTimeout(run, 1000);
  } else {
    window.addEventListener('load', () => {
      if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run, { timeout: 4000 });
      else setTimeout(run, 1000);
    }, { once: true });
  }
}

/* ---------------- boot ---------------- */

function boot() {
  try { injectGears(); } catch { /* static fallbacks remain */ }
  try { initReveal(); } catch { /* .reveal handled by fallback below */ }
  try {
    if (!document.querySelector('.reveal.is-visible') && typeof IntersectionObserver !== 'function') {
      document.querySelectorAll('.reveal').forEach((el) => el.classList.add('is-visible'));
    }
  } catch { /* noop */ }
  try { initCounters(); } catch { /* static 0 labels remain */ }
  try { initPromptStrip(); } catch { /* native form GET still works */ }
  try {
    const year = document.getElementById('year');
    if (year) year.textContent = String(new Date().getFullYear());
  } catch { /* noop */ }
  scheduleGallery();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}
