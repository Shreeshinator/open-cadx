// OpenCadX prompt-to-CAD engine (local, offline, deterministic — no LLM, no API key).
//
// Pipeline mirror of the CadXStudio-style flow, adapted honestly for local use:
//   prompt text -> parsePrompt() -> editable feature list (+ readable code mirror)
//
// Coordinate convention used throughout this file (builder must match):
//   - box / cylinder / sphere x,y,z are CENTRE positions (z = vertical centre).
//   - hole x,y are centre positions on the top face, drilling down (-Z).
//   - sketchExtrude x,y are the profile centre; offset is the Z start offset.
//   - revolve / patterns are centred on the origin.
// All units are millimetres, all angles degrees.
//
// Limitations (by design): keyword + dimension parsing only. It handles the
// documented example parts (plates, brackets, gears, flanges, enclosures,
// phone cases) and common follow-up edits, but exotic free-form requests fall
// back to a plain plate with understood:false and guidance.

// ---------------------------------------------------------------------------
// uid + feature factory
// ---------------------------------------------------------------------------

let _uidCounter = 0;

/** Unique id string for a feature. */
export function uid() {
  _uidCounter += 1;
  const timePart = Date.now().toString(36);
  const randPart = Math.floor(Math.random() * 2176782336).toString(36);
  return 'f' + timePart + _uidCounter.toString(36) + randPart;
}

const FEATURE_DEFAULTS = {
  box:            { length: 100, width: 60, height: 8, x: 0, y: 0, z: 0, rotZ: 0 },
  cylinder:       { diameter: 40, height: 40, x: 0, y: 0, z: 0, axis: 'vertical' },
  sphere:         { diameter: 40, x: 0, y: 0, z: 0 },
  sketchExtrude:  { plane: 'XY', profile: 'rectangle', length: 50, width: 30, radius: 10,
                    sides: 6, outerRadius: 20, cornerR: 0, points: null, depth: 10,
                    direction: 'positive', operation: 'add', offset: 0, x: 0, y: 0 },
  revolve:        { innerRadius: 10, outerRadius: 25, height: 30, angle: 360 },
  hole:           { diameter: 6, depth: 20, x: 0, y: 0, counterboreDiameter: 0, counterboreDepth: 0 },
  fillet:         { radius: 2, scope: 'all' },
  chamfer:        { distance: 2, scope: 'all' },
  shell:          { thickness: 2, openFace: 'top' },
  patternLinear:  { count: 3, dx: 20, dy: 0, dz: 0 },
  patternCircular:{ count: 6, totalAngle: 360 },
  code:           { code: '', operation: 'add' },
};

const FEATURE_NAMES = {
  box: 'Box', cylinder: 'Cylinder', sphere: 'Sphere', sketchExtrude: 'Sketch Extrude',
  revolve: 'Revolve', hole: 'Hole', fillet: 'Fillet', chamfer: 'Chamfer', shell: 'Shell',
  patternLinear: 'Linear Pattern', patternCircular: 'Circular Pattern', code: 'Code',
};

// Numeric keys that may legitimately be negative / zero-centred.
const FREE_NUMBER_KEYS = new Set(['x', 'y', 'z', 'dx', 'dy', 'dz', 'offset', 'rotZ']);
// Numeric keys that must be > 0 (invalid values fall back to the default).
const STRICT_POSITIVE_KEYS = new Set([
  'length', 'width', 'height', 'diameter', 'thickness', // depth excluded: 0 = through-all sentinel
  'outerRadius', 'innerRadius', 'totalAngle',
]);
const INTEGER_KEYS = new Set(['count', 'sides']);

const ENUM_VALUES = {
  profile: ['rectangle', 'circle', 'polygon'],
  direction: ['positive', 'negative', 'symmetric'],
  operation: ['add', 'cut'],
  scope: ['all', 'vertical', 'top'],
  openFace: ['top', 'bottom', 'front'],
  axis: ['vertical', 'horizontal'],
};

function clampNum(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function sanitizePoints(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const p of value) {
    let px = null;
    let py = null;
    if (Array.isArray(p) && p.length >= 2) { px = Number(p[0]); py = Number(p[1]); }
    else if (p && typeof p === 'object') { px = Number(p.x); py = Number(p.y); }
    if (Number.isFinite(px) && Number.isFinite(py)) out.push([px, py]);
  }
  return out.length >= 3 ? out : null;
}

function sanitizeParams(type, params) {
  const defaults = FEATURE_DEFAULTS[type];
  const out = Object.assign({}, defaults);
  if (out.points !== undefined) out.points = null;
  if (!params || typeof params !== 'object') return out;

  for (const key of Object.keys(defaults)) {
    if (!(key in params)) continue;
    const v = params[key];

    if (key === 'points') { out.points = sanitizePoints(v); continue; }

    if (typeof defaults[key] === 'string') {
      if (typeof v !== 'string') continue;
      if (key === 'plane') {
        const up = v.toUpperCase();
        if (up === 'XY' || up === 'XZ' || up === 'YZ') out.plane = up;
        continue;
      }
      const allowed = ENUM_VALUES[key];
      if (allowed && allowed.indexOf(v) === -1) continue;
      out[key] = v; // includes code:'' which is a legitimate empty snippet
      continue;
    }

    if (typeof defaults[key] === 'number') {
      let n = Number(v);
      if (!Number.isFinite(n)) continue; // keep default
      if (INTEGER_KEYS.has(key)) n = Math.round(n);
      if (key === 'count') n = clampNum(n, 1, 100);
      else if (key === 'sides') n = clampNum(n, 3, 100);
      else if (key === 'angle') n = clampNum(n, 1, 360);
      else if (FREE_NUMBER_KEYS.has(key)) { /* any finite value is fine */ }
      else if (STRICT_POSITIVE_KEYS.has(key)) { if (n <= 0) n = defaults[key]; }
      else if (n < 0) n = 0; // radius / distance / cornerR / counterbore*: zero allowed
      out[key] = n;
    }
  }
  return out;
}

/**
 * Create a feature with sane defaults for its type.
 * Unknown types fall back to a box (defensive; callers should pass valid types).
 */
export function makeFeature(type, params, name) {
  const safeType = Object.prototype.hasOwnProperty.call(FEATURE_DEFAULTS, type) ? type : 'box';
  const cleanName = (typeof name === 'string' && name.trim()) ? name.trim() : FEATURE_NAMES[safeType];
  return {
    id: uid(),
    name: cleanName,
    type: safeType,
    suppressed: false,
    params: sanitizeParams(safeType, params || {}),
  };
}

/**
 * Starter design: mounting plate 100x60x8 mm with 4 holes at inset corners
 * (inset = max(8, holeDia) = 8 mm, so centres at x=±42, y=±22).
 */
export function defaultFeatures() {
  const plate = makeFeature('box', { length: 100, width: 60, height: 8, x: 0, y: 0, z: 0, rotZ: 0 }, 'Mounting Plate');
  const hx = 100 / 2 - 8;
  const hy = 60 / 2 - 8;
  const corners = [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]];
  const holes = corners.map((c, i) =>
    makeFeature('hole', { diameter: 6, depth: 8, x: c[0], y: c[1], counterboreDiameter: 0, counterboreDepth: 0 }, 'Hole ' + (i + 1)));
  return [plate].concat(holes);
}

// ---------------------------------------------------------------------------
// PARAM_DEFS — slider definitions for app.js (numeric params only; enum
// params such as plane/profile/scope are rendered as selects by the UI).
// ---------------------------------------------------------------------------

function def(key, label, min, max, step, unit, integer) {
  const d = { key: key, label: label, min: min, max: max, step: step, unit: unit };
  if (integer) d.integer = true;
  return d;
}

export const PARAM_DEFS = {
  box: [
    def('length', 'Length', 5, 500, 1, 'mm'),
    def('width', 'Width', 5, 500, 1, 'mm'),
    def('height', 'Height', 1, 500, 1, 'mm'),
    def('x', 'X', -500, 500, 1, 'mm'),
    def('y', 'Y', -500, 500, 1, 'mm'),
    def('z', 'Z', -500, 500, 1, 'mm'),
    def('rotZ', 'Rotation Z', 0, 360, 1, '°'),
  ],
  cylinder: [
    def('diameter', 'Diameter', 1, 500, 1, 'mm'),
    def('height', 'Height', 1, 500, 1, 'mm'),
    def('x', 'X', -500, 500, 1, 'mm'),
    def('y', 'Y', -500, 500, 1, 'mm'),
    def('z', 'Z', -500, 500, 1, 'mm'),
  ],
  sphere: [
    def('diameter', 'Diameter', 1, 500, 1, 'mm'),
    def('x', 'X', -500, 500, 1, 'mm'),
    def('y', 'Y', -500, 500, 1, 'mm'),
    def('z', 'Z', -500, 500, 1, 'mm'),
  ],
  sketchExtrude: [
    def('length', 'Length', 1, 500, 1, 'mm'),
    def('width', 'Width', 1, 500, 1, 'mm'),
    def('radius', 'Radius', 0, 250, 0.5, 'mm'),
    def('sides', 'Sides', 3, 64, 1, '', true),
    def('outerRadius', 'Outer Radius', 0, 250, 0.5, 'mm'),
    def('cornerR', 'Corner Radius', 0, 50, 0.5, 'mm'),
    def('depth', 'Depth', 0.5, 500, 0.5, 'mm'),
    def('offset', 'Offset', -500, 500, 1, 'mm'),
    def('x', 'X', -500, 500, 1, 'mm'),
    def('y', 'Y', -500, 500, 1, 'mm'),
  ],
  revolve: [
    def('innerRadius', 'Inner Radius', 0, 250, 0.5, 'mm'),
    def('outerRadius', 'Outer Radius', 0, 250, 0.5, 'mm'),
    def('height', 'Height', 1, 500, 1, 'mm'),
    def('angle', 'Angle', 15, 360, 1, '°'),
  ],
  hole: [
    def('diameter', 'Diameter', 0.5, 200, 0.5, 'mm'),
    def('depth', 'Depth', 1, 300, 1, 'mm'),
    def('x', 'X', -500, 500, 1, 'mm'),
    def('y', 'Y', -500, 500, 1, 'mm'),
    def('counterboreDiameter', 'Counterbore Ø', 0, 200, 0.5, 'mm'),
    def('counterboreDepth', 'Counterbore Depth', 0, 50, 0.5, 'mm'),
  ],
  fillet: [
    def('radius', 'Radius', 0, 20, 0.5, 'mm'),
  ],
  chamfer: [
    def('distance', 'Distance', 0, 20, 0.5, 'mm'),
  ],
  shell: [
    def('thickness', 'Thickness', 0.5, 25, 0.5, 'mm'),
  ],
  patternLinear: [
    def('count', 'Count', 2, 24, 1, '', true),
    def('dx', 'DX', -500, 500, 1, 'mm'),
    def('dy', 'DY', -500, 500, 1, 'mm'),
    def('dz', 'DZ', -500, 500, 1, 'mm'),
  ],
  patternCircular: [
    def('count', 'Count', 2, 24, 1, '', true),
    def('totalAngle', 'Total Angle', 15, 360, 1, '°'),
  ],
  code: [],
};

// Example prompts shown in the UI (CadX docs-style, numbers paraphrased).
export const EXAMPLE_PROMPTS = [
  'Create a rounded rectangular box 80 x 50 x 25 mm with a 5 mm fillet',
  'Make an L-bracket 100 mm long, 60 mm wide and 80 mm tall, 6 mm thick, with two Ø6 holes in the base',
  'Create a cylindrical enclosure 120 mm diameter and 60 mm tall with a 3 mm wall open at the top',
  'Create a spur gear with 20 teeth, module 2, thickness 10 mm and a bore diameter of 8 mm',
  'Create a flange 100 mm diameter and 12 mm thick with a Ø30 bore and 6 holes of Ø6 on a bolt circle diameter of 80 mm',
  'Create a phone case 150 x 75 x 10 mm with a 2 mm shell open at the top and a Ø12 camera cutout',
  'Create a mounting plate 100 x 60 x 8 mm with 4 holes of Ø6 mm, 10 mm from the edges',
];

// ---------------------------------------------------------------------------
// Number / dimension extraction helpers (all operate on lowercased text)
// ---------------------------------------------------------------------------

const NUM_NC = '\\d+(?:\\.\\d+)?'; // non-capturing number source for RegExp()

function round3(n) { return Math.round(n * 1000) / 1000; }
function round1(n) { return Math.round(n * 10) / 10; }
function fmt(n) {
  const v = Number(n);
  return Number.isFinite(v) ? String(Math.round(v * 100) / 100) : '0';
}

function matchNum(t, re) {
  const m = t.match(re);
  if (!m) return null;
  const n = parseFloat(m[1]);
  return Number.isFinite(n) ? n : null;
}

// "100mm long" / "100-long" / "100 in length"
function numBeforeWord(t, words) {
  return matchNum(t, new RegExp('(' + NUM_NC + ')\\s*(?:mm)?[\\s-]*(?:in\\s+)?(?:' + words + ')\\b'));
}

// "length 100" / "length of 100mm"
function numAfterWord(t, words) {
  return matchNum(t, new RegExp('(?:' + words + ')[^0-9]{0,24}?(' + NUM_NC + ')'));
}

function dimNear(t, words) {
  const before = numBeforeWord(t, words);
  if (before !== null) return before;
  return numAfterWord(t, words);
}

function diaSymbol(t) {
  return matchNum(t, new RegExp('[øØ]\\s*(' + NUM_NC + ')'));
}

function genericDiameter(t) {
  const d = dimNear(t, 'diameter|dia\\.?');
  return d !== null ? d : diaSymbol(t);
}

function thickNear(t) { return dimNear(t, 'thickness|thick'); }

function allNumbers(t) {
  const m = t.match(new RegExp(NUM_NC, 'g'));
  return m ? m.map(Number).filter(Number.isFinite) : [];
}

function tripleDims(t) {
  const m = t.match(new RegExp('(' + NUM_NC + ')\\s*(?:mm\\s*)?[x×*]\\s*(' + NUM_NC + ')\\s*(?:mm\\s*)?[x×*]\\s*(' + NUM_NC + ')'));
  if (!m) return null;
  const a = [Number(m[1]), Number(m[2]), Number(m[3])];
  return a.every(Number.isFinite) ? a : null;
}

function pairDims(t) {
  const m = t.match(new RegExp('(' + NUM_NC + ')\\s*(?:mm\\s*)?[x×*]\\s*(' + NUM_NC + ')'));
  if (!m) return null;
  const a = [Number(m[1]), Number(m[2])];
  return a.every(Number.isFinite) ? a : null;
}

const WORD_NUMBERS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
};

/** Parse "<n> <unit>" / "<n>x Ø<d> <unit>" / word numbers. Returns {value, explicit}. */
function countNear(t, unitAlt) {
  let n = matchNum(t, new RegExp('(' + NUM_NC + ')\\s*(?:[x×]\\s*(?:[øØ]\\s*' + NUM_NC + '\\s*(?:mm\\s*)?)?)?(?:' + unitAlt + ')\\b'));
  if (n !== null) return { value: Math.round(n), explicit: true };
  n = matchNum(t, new RegExp('(' + NUM_NC + ')\\s*-\\s*(?:' + unitAlt + ')\\b'));
  if (n !== null) return { value: Math.round(n), explicit: true };
  const wordList = Object.keys(WORD_NUMBERS).join('|');
  const wm = t.match(new RegExp('\\b(' + wordList + ')\\s+(?:[øØ]\\s*' + NUM_NC + '\\s*(?:mm\\s*)?)?(?:' + unitAlt + ')\\b'));
  if (wm) return { value: WORD_NUMBERS[wm[1]], explicit: true };
  n = matchNum(t, new RegExp('(?:' + unitAlt + ')\\s*[:=]\\s*(' + NUM_NC + ')'));
  if (n !== null) return { value: Math.round(n), explicit: true };
  return { value: null, explicit: false };
}

/**
 * Hole/bore diameter with conservative patterns (requires mm, Ø, the word
 * diameter, or hole-adjacency — plain counts like "4 holes" never match).
 * Pass allowGeneric=false when a generic "diameter N" in the text likely
 * refers to the part (e.g. flange disc) rather than the holes.
 */
function holeDiameter(t, allowGeneric) {
  let n;
  n = matchNum(t, new RegExp('(?:holes?|bolts?|bores?)\\s*(?:diameter|dia\\.?|size)\\s*(?:of\\s*)?[øØ]?\\s*(' + NUM_NC + ')'));
  if (n !== null) return n;
  n = matchNum(t, new RegExp('(?:holes?|bolts?|bores?)\\s*(?:of\\s*)?[øØ]\\s*(' + NUM_NC + ')'));
  if (n !== null) return n;
  n = matchNum(t, new RegExp('(' + NUM_NC + ')\\s*mm\\s*(?:diameter\\s*)?(?:holes?|bolts?|bores?)\\b'));
  if (n !== null) return n;
  n = matchNum(t, new RegExp('(' + NUM_NC + ')\\s*(?:diameter|dia\\.?)\\s*(?:holes?|bolts?|bores?)\\b'));
  if (n !== null) return n;
  n = matchNum(t, new RegExp('[øØ]\\s*(' + NUM_NC + ')\\s*(?:mm\\s*)?(?:holes?|bolts?|bores?)\\b'));
  if (n !== null) return n;
  n = matchNum(t, new RegExp('(?:holes?|bores?)\\s*(?:of\\s*)?(' + NUM_NC + ')\\s*mm\\b(?!\\s*from)'));
  if (n !== null) return n;
  if (allowGeneric !== false && /\b(holes?|bores?)\b/.test(t)) {
    n = dimNear(t, 'diameter|dia\\.?');
    if (n !== null) return n;
    n = diaSymbol(t);
    if (n !== null) return n;
  }
  return null;
}

function boreDiameter(t) {
  let n;
  n = matchNum(t, new RegExp('(?:bore|inner diameter|centre hole|center hole)\\s*(?:diameter|dia\\.?)?\\s*(?:of\\s*)?[øØ]?\\s*(' + NUM_NC + ')'));
  if (n !== null) return n;
  n = matchNum(t, new RegExp('(' + NUM_NC + ')\\s*mm\\s*(?:centre|center|central)?\\s*(?:bore|inner)\\b'));
  if (n !== null) return n;
  n = matchNum(t, new RegExp('[øØ]\\s*(' + NUM_NC + ')\\s*(?:mm\\s*)?(?:centre|center|central)?\\s*(?:bore|inner)\\b'));
  if (n !== null) return n;
  n = matchNum(t, new RegExp('(' + NUM_NC + ')\\s*[øØ]\\s*(?:bore|inner)\\b'));
  if (n !== null) return n;
  return null;
}

// Outer/part diameter, excluding a bore diameter mentioned in the same text
// (e.g. "flange Ø100 bore diameter 30" -> 100, "gear ... bore diameter of 8" -> null).
function outerDiameter(t) {
  const bore = boreDiameter(t);
  const before = numBeforeWord(t, 'diameter|dia\\.?');
  if (before !== null && before !== bore) return before;
  const sym = diaSymbol(t);
  if (sym !== null && sym !== bore) return sym;
  const after = numAfterWord(t, 'diameter|dia\\.?');
  if (after !== null && after !== bore) return after;
  if (before !== null) return before;
  return null;
}

function insetFromText(t) {
  let n;
  n = matchNum(t, new RegExp('(' + NUM_NC + ')\\s*mm\\s*from\\s*(?:the\\s*)?(?:edges?|sides?)\\b'));
  if (n !== null) return n;
  n = matchNum(t, new RegExp('inset[^0-9]{0,16}?(' + NUM_NC + ')'));
  if (n !== null) return n;
  n = matchNum(t, new RegExp('(' + NUM_NC + ')\\s*mm\\s*inset\\b'));
  if (n !== null) return n;
  return null;
}

// kindWords e.g. 'fillet' or 'chamfer|bevel'. Bare "rounded" alone does not
// yield a radius (avoids grabbing the next dimension, e.g. "rounded box 80x...").
function filletLikeValue(t, kindWords) {
  let n;
  n = matchNum(t, new RegExp('(' + NUM_NC + ')\\s*mm\\s*(?:' + kindWords + ')\\b'));
  if (n !== null) return n;
  n = matchNum(t, new RegExp('(?:' + kindWords + ')\\s*(?:radius\\s*)?(?:of\\s*)?(' + NUM_NC + ')\\s*(?:mm)?\\b'));
  if (n !== null) return n;
  if (kindWords.indexOf('fillet') !== -1) {
    n = matchNum(t, new RegExp('(?:corner\\s*radius|radius)\\s*(?:of\\s*)?(' + NUM_NC + ')'));
    if (n !== null) return n;
  }
  return null;
}

function wallThicknessValue(t) {
  let n;
  n = matchNum(t, new RegExp('(' + NUM_NC + ')\\s*mm\\s*(?:wall|shell|thick)\\w*\\b'));
  if (n !== null) return n;
  n = matchNum(t, new RegExp('(?:walls?|shell)\\s*(?:thickness|thick)?\\s*(?:of\\s*)?(' + NUM_NC + ')'));
  if (n !== null) return n;
  return dimNear(t, 'thickness|thick');
}

function scopeFromText(t) {
  if (/\bvertical\b/.test(t)) return 'vertical';
  if (/\btop\b/.test(t)) return 'top';
  return 'all';
}

function openFaceFromText(t) {
  if (/open[^.]{0,24}?\bfront\b/.test(t)) return 'front';
  if (/open[^.]{0,24}?\bbottom\b/.test(t)) return 'bottom';
  return 'top';
}

/** Length/width/height from words, else triple, else pair, else fallback. */
function boxDimsFromText(t, fallback) {
  const trip = tripleDims(t);
  const pair = trip ? null : pairDims(t);
  let length = dimNear(t, 'length|long');
  if (length === null) length = trip ? trip[0] : (pair ? pair[0] : fallback.length);
  let width = dimNear(t, 'width|wide');
  if (width === null) width = trip ? trip[1] : (pair ? pair[1] : fallback.width);
  let height = dimNear(t, 'height|tall');
  if (height === null && trip) height = trip[2]; // triple beats a stray "thick" (e.g. wall thickness)
  if (height === null) height = thickNear(t);
  if (height === null) height = fallback.height;
  return { length: length, width: width, height: height };
}

function counterboreFromText(t, holeDia, height) {
  if (!/counterbore|counter-bore|cbore/.test(t)) {
    return { counterboreDiameter: 0, counterboreDepth: 0 };
  }
  let d = matchNum(t, new RegExp('(?:counterbore|counter-bore|cbore)[^0-9ø]{0,24}?[øØ]?\\s*(' + NUM_NC + ')'));
  if (d === null) d = holeDia * 1.8;
  let dep = matchNum(t, new RegExp('(?:counterbore\\s*depth|cb\\s*depth)[^0-9]{0,16}?(' + NUM_NC + ')'));
  if (dep === null) dep = matchNum(t, new RegExp('(' + NUM_NC + ')\\s*mm\\s*(?:counterbore\\s*depth|deep)'));
  if (dep === null) dep = height * 0.4;
  return { counterboreDiameter: round1(d), counterboreDepth: round1(dep) };
}

// ---------------------------------------------------------------------------
// Feature builders used by the parser
// ---------------------------------------------------------------------------

function linspace(a, b, n) {
  if (n <= 1) return [(a + b) / 2];
  const out = [];
  for (let i = 0; i < n; i++) out.push(a + (b - a) * (i / (n - 1)));
  return out;
}

/**
 * Holes on a rectangular plate (centre-based coords).
 * centred + no explicit count (or count 1) -> single centre hole.
 * count 2 -> along length; 4 -> corners; otherwise an even grid.
 */
function makePlateHoles(opts) {
  const L = opts.length;
  const W = opts.width;
  const holeDia = opts.holeDia;
  const depth = opts.depth !== null && opts.depth !== undefined ? opts.depth : opts.height;
  let inset = (opts.inset !== null && opts.inset !== undefined) ? opts.inset : Math.max(8, holeDia);
  const maxInset = Math.max(0, Math.min(L, W) / 2 - holeDia / 2);
  if (inset > maxInset) inset = maxInset;
  if (inset < 0) inset = 0;
  const hx = Math.max(0, L / 2 - inset);
  const hy = Math.max(0, W / 2 - inset);
  const count = Math.max(1, Math.round(opts.count) || 1);

  let positions;
  if ((opts.centred && !opts.countExplicit) || count === 1) {
    positions = [[0, 0]];
  } else if (count === 2) {
    positions = [[-hx, 0], [hx, 0]];
  } else if (count === 3) {
    positions = [[-hx, -hy], [hx, -hy], [0, hy]];
  } else if (count === 4) {
    positions = [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]];
  } else {
    const cols = clampNum(Math.ceil(Math.sqrt(count * (L / Math.max(1, W)))), 1, count);
    const rows = Math.ceil(count / cols);
    const xs = linspace(-hx, hx, cols);
    const ys = linspace(-hy, hy, rows);
    positions = [];
    for (let r = 0; r < rows && positions.length < count; r++) {
      for (let c = 0; c < cols && positions.length < count; c++) {
        positions.push([xs[c], ys[r]]);
      }
    }
  }

  const prefix = opts.namePrefix || 'Hole';
  return positions.map((pos, i) => makeFeature('hole', {
    diameter: holeDia,
    depth: depth,
    x: round3(pos[0]),
    y: round3(pos[1]),
    counterboreDiameter: opts.counterboreDiameter || 0,
    counterboreDepth: opts.counterboreDepth || 0,
  }, prefix + ' ' + (i + 1)));
}

function makeCircleHoles(count, circleDia, holeDia, depth, cbDia, cbDepth, namePrefix) {
  const r = circleDia / 2;
  const out = [];
  const n = Math.max(1, Math.round(count) || 1);
  for (let i = 0; i < n; i++) {
    const a = (90 + (i * 360) / n) * (Math.PI / 180); // first bolt at top
    out.push(makeFeature('hole', {
      diameter: holeDia,
      depth: depth,
      x: round3(Math.cos(a) * r),
      y: round3(Math.sin(a) * r),
      counterboreDiameter: cbDia || 0,
      counterboreDepth: cbDepth || 0,
    }, namePrefix + ' ' + (i + 1)));
  }
  return out;
}

// Trapezoid gear outline, 4 points per tooth (root/tip), tooth centred on
// each pitch step. Radii per contract: tip = pitch/2 + module,
// root = pitch/2 - 1.25*module.
function gearOutline(teeth, pitchDia, mod, boreDia) {
  const pitchR = pitchDia / 2;
  let tipR = pitchR + mod;
  let rootR = pitchR - 1.25 * mod;
  const minRoot = Math.max(1, boreDia / 2 + 1);
  if (rootR < minRoot) rootR = Math.min(minRoot, pitchR);
  if (tipR <= rootR) tipR = rootR + mod;
  const step = (2 * Math.PI) / teeth;
  const frac = [[0.10, rootR], [0.35, tipR], [0.65, tipR], [0.90, rootR]];
  const points = [];
  for (let i = 0; i < teeth; i++) {
    for (const fr of frac) {
      const a = (i + fr[0]) * step;
      points.push([round3(Math.cos(a) * fr[1]), round3(Math.sin(a) * fr[1])]);
    }
  }
  return { points: points, tipR: tipR, rootR: rootR };
}

// ---------------------------------------------------------------------------
// Create-mode branches (checked in this order by parsePrompt)
// ---------------------------------------------------------------------------

function createGear(t) {
  if (!/gear|sprocket|cog/.test(t)) return null;
  const teethInfo = countNear(t, 'teeth|tooth');
  const teeth = clampNum(Math.round(teethInfo.value !== null ? teethInfo.value : 20), 3, 200);

  let mod = matchNum(t, new RegExp('(?:module|mod)\\s*(?:of\\s*)?(' + NUM_NC + ')'));
  let pitchDia = matchNum(t, new RegExp('(' + NUM_NC + ')\\s*mm\\s*pitch\\b'));
  if (pitchDia === null) {
    pitchDia = matchNum(t, new RegExp('pitch\\s*(?:diameter|dia\\.?)?[^0-9]{0,16}?(' + NUM_NC + ')'));
  }
  if (pitchDia === null && mod !== null) pitchDia = teeth * mod;
  if (pitchDia === null) {
    const outer = outerDiameter(t);
    if (outer !== null) pitchDia = outer;
  }
  if (pitchDia !== null && mod === null) mod = pitchDia / teeth;
  if (mod === null) mod = 2;
  if (pitchDia === null) pitchDia = teeth * mod;

  let thickness = thickNear(t);
  if (thickness === null) thickness = dimNear(t, 'depth|deep');
  if (thickness === null) thickness = 10;

  let boreDia = boreDiameter(t);
  if (boreDia === null && /\bhole\b/.test(t)) boreDia = holeDiameter(t, false);
  if (boreDia === null) boreDia = round1(Math.max(6, pitchDia * 0.2));

  const outline = gearOutline(teeth, pitchDia, mod, boreDia);
  const gear = makeFeature('sketchExtrude', {
    plane: 'XY', profile: 'polygon',
    length: round1(outline.tipR * 2), width: round1(outline.tipR * 2),
    radius: round1(pitchDia / 2), sides: teeth, outerRadius: round1(outline.tipR),
    cornerR: 0, points: outline.points, depth: thickness,
    direction: 'positive', operation: 'add', offset: 0, x: 0, y: 0,
  }, 'Spur Gear');
  const bore = makeFeature('hole', {
    diameter: boreDia, depth: thickness, x: 0, y: 0, counterboreDiameter: 0, counterboreDepth: 0,
  }, 'Bore');
  return {
    features: [gear, bore],
    message: 'Spur gear: ' + teeth + ' teeth, module ' + fmt(mod) + ', pitch Ø' + fmt(pitchDia) +
      ' mm, ' + fmt(thickness) + ' mm thick, Ø' + fmt(boreDia) + ' mm bore.',
  };
}

function createFlange(t) {
  if (!/flange/.test(t)) return null;
  const outer = outerDiameter(t);
  const discDia = outer !== null ? outer : 100;
  let thickness = thickNear(t);
  if (thickness === null) thickness = dimNear(t, 'height|tall');
  if (thickness === null) thickness = 12;

  let pcd = matchNum(t, new RegExp('(?:bolt circle|pitch circle|pcd)[^0-9]{0,28}?(' + NUM_NC + ')'));
  if (pcd === null) pcd = matchNum(t, new RegExp('(' + NUM_NC + ')\\s*mm\\s*(?:bolt circle|pcd)\\b'));
  if (pcd === null) pcd = discDia * 0.75;

  const boltInfo = countNear(t, 'bolt holes|holes|bolts');
  const boltCount = clampNum(Math.round(boltInfo.value !== null ? boltInfo.value : 6), 1, 64);
  // Bolt-hole diameter: patterns anchored on "holes/bolts" only, so a
  // preceding "30mm bore" can't be mistaken for the bolt size.
  let boltDia = matchNum(t, new RegExp('(' + NUM_NC + ')\\s*mm\\s*(?:diameter\\s*)?(?:bolt\\s*)?holes?\\b'));
  if (boltDia === null) boltDia = matchNum(t, new RegExp('(?:bolt\\s*holes?|holes?)\\s*(?:diameter|dia\\.?|size)?\\s*(?:of\\s*)?[øØ]?\\s*(' + NUM_NC + ')'));
  if (boltDia === null) boltDia = matchNum(t, new RegExp('[øØ]\\s*(' + NUM_NC + ')\\s*(?:mm\\s*)?(?:bolt\\s*)?holes?\\b'));
  if (boltDia === null) boltDia = holeDiameter(t, false);
  if (boltDia !== null && boltDia === boreDiameter(t)) boltDia = null;
  if (boltDia === null) boltDia = 6;
  if (pcd < discDia) boltDia = Math.min(boltDia, Math.max(1, discDia - pcd - 1));
  else boltDia = Math.min(boltDia, Math.max(1, discDia * 0.4));

  let boreDia = boreDiameter(t);
  if (boreDia === null) boreDia = round1(discDia * 0.25);
  boreDia = Math.min(boreDia, Math.max(2, pcd - boltDia - 2));

  const cb = counterboreFromText(t, boltDia, thickness);
  const features = [
    makeFeature('cylinder', { diameter: discDia, height: thickness, x: 0, y: 0, z: 0, axis: 'vertical' }, 'Flange'),
    makeFeature('hole', { diameter: boreDia, depth: thickness, x: 0, y: 0, counterboreDiameter: 0, counterboreDepth: 0 }, 'Centre Bore'),
  ].concat(makeCircleHoles(boltCount, pcd, boltDia, thickness, cb.counterboreDiameter, cb.counterboreDepth, 'Bolt Hole'));

  let msg = 'Flange: Ø' + fmt(discDia) + ' mm disc, ' + fmt(thickness) + ' mm thick, Ø' + fmt(boreDia) +
    ' mm centre bore, ' + boltCount + 'x Ø' + fmt(boltDia) + ' mm bolt holes on Ø' + fmt(pcd) + ' mm bolt circle.';
  if (cb.counterboreDiameter > 0) msg += ' Counterbored Ø' + fmt(cb.counterboreDiameter) + ' mm.';
  return { features: features, message: msg };
}

function createBracket(t) {
  if (!/bracket|l[-\s]*shaped/.test(t)) return null;
  const trip = tripleDims(t);
  const pair = trip ? null : pairDims(t);
  let L = dimNear(t, 'length|long');
  if (L === null) L = trip ? trip[0] : (pair ? pair[0] : 80);
  let W = dimNear(t, 'width|wide');
  if (W === null) W = trip ? trip[1] : (pair ? pair[1] : 50);
  let H = dimNear(t, 'height|tall');
  if (H === null && trip) H = trip[2];
  if (H === null) H = 80;
  let plateT = thickNear(t);
  if (plateT === null) plateT = 6;

  const holeDia = holeDiameter(t) !== null ? holeDiameter(t) : 6;
  const holeInfo = countNear(t, 'holes|bolts');
  const holeCount = holeInfo.value !== null ? holeInfo.value : 2;

  let filletR = filletLikeValue(t, 'fillet');
  if (filletR === null) filletR = 3;
  const maxFillet = Math.max(0.5, plateT / 2 - 0.5);
  if (filletR > maxFillet) filletR = maxFillet;

  const features = [
    makeFeature('box', { length: L, width: W, height: plateT, x: 0, y: 0, z: plateT / 2, rotZ: 0 }, 'Base Plate'),
    makeFeature('box', {
      length: L, width: plateT, height: H,
      x: 0, y: -(W / 2) + plateT / 2, z: H / 2, rotZ: 0,
    }, 'Vertical Plate'),
    makeFeature('fillet', { radius: round1(filletR), scope: 'vertical' }, 'Inner Fillet'),
  ].concat(makePlateHoles({
    length: L, width: W, height: plateT, holeDia: holeDia,
    inset: insetFromText(t), count: holeCount, centred: false,
    countExplicit: holeInfo.explicit, depth: 0, // through-all: holes are in the base, below the upright top
    counterboreDiameter: 0, counterboreDepth: 0, namePrefix: 'Mounting Hole',
  }));

  return {
    features: features,
    message: 'L-bracket: ' + fmt(L) + 'x' + fmt(W) + ' mm base ' + fmt(plateT) + ' mm thick, ' +
      fmt(H) + ' mm tall upright, inner fillet R' + fmt(round1(filletR)) + ', ' +
      (holeInfo.value !== null ? holeInfo.value : 2) + 'x Ø' + fmt(holeDia) + ' mm hole(s) in the base.',
  };
}

function cameraDiameter(t) {
  let n;
  n = matchNum(t, new RegExp('(' + NUM_NC + ')\\s*mm\\s*camera\\b'));
  if (n !== null) return n;
  n = matchNum(t, new RegExp('[øØ]\\s*(' + NUM_NC + ')\\s*(?:mm\\s*)?camera\\b'));
  if (n !== null) return n;
  n = matchNum(t, new RegExp('(' + NUM_NC + ')\\s*mm\\s*(?:diameter\\s*)?camera\\b'));
  if (n !== null) return n;
  n = matchNum(t, new RegExp('camera[^0-9]{0,24}?[øØ]?\\s*(' + NUM_NC + ')'));
  if (n !== null) return n;
  n = holeDiameter(t, false);
  if (n !== null) return n;
  return 12;
}

function createShell(t) {
  if (!/phone\s*case|enclosure|\bshell\b|open\s*box|hollow\s*(box|case|container)|container|\bcase\b/.test(t)) return null;
  const cylindrical = /cylind/.test(t);
  let wall = wallThicknessValue(t);
  if (wall === null) wall = (cylindrical || /enclosure/.test(t)) ? 3 : 2;
  const openFace = openFaceFromText(t);
  const hasCamera = /camera/.test(t);

  if (cylindrical) {
    const gd = outerDiameter(t);
    const dia = gd !== null ? gd : 100;
    let height = dimNear(t, 'height|tall');
    if (height === null) height = dimNear(t, 'length|long');
    if (height === null) height = 60;
    const features = [
      makeFeature('cylinder', { diameter: dia, height: height, x: 0, y: 0, z: 0, axis: 'vertical' }, 'Enclosure'),
      makeFeature('shell', { thickness: wall, openFace: openFace }, 'Shell'),
    ];
    const boreDia = boreDiameter(t);
    if (boreDia !== null) {
      features.push(makeFeature('hole', {
        diameter: boreDia, depth: height, x: 0, y: 0, counterboreDiameter: 0, counterboreDepth: 0,
      }, 'Bore'));
    }
    if (hasCamera) {
      features.push(makeFeature('hole', {
        diameter: cameraDiameter(t), depth: height, x: round3(dia / 4), y: 0,
        counterboreDiameter: 0, counterboreDepth: 0,
      }, 'Camera Cutout'));
    }
    return {
      features: features,
      message: 'Cylindrical enclosure: Ø' + fmt(dia) + ' mm, ' + fmt(height) + ' mm tall, ' +
        fmt(wall) + ' mm wall shell open at the ' + openFace + '.',
    };
  }

  const dims = boxDimsFromText(t, { length: 120, width: 80, height: 40 });
  const boxName = /phone/.test(t) ? 'Phone Case' : (/enclosure/.test(t) ? 'Enclosure' : 'Shell Box');
  const features = [
    makeFeature('box', { length: dims.length, width: dims.width, height: dims.height, x: 0, y: 0, z: 0, rotZ: 0 }, boxName),
    makeFeature('shell', { thickness: wall, openFace: openFace }, 'Shell'),
  ];
  if (hasCamera) {
    const camDia = cameraDiameter(t);
    const insetCam = Math.max(14, camDia);
    features.push(makeFeature('hole', {
      diameter: camDia, depth: dims.height,
      x: round3(Math.max(0, dims.length / 2 - insetCam)),
      y: round3(Math.max(0, dims.width / 2 - insetCam)),
      counterboreDiameter: 0, counterboreDepth: 0,
    }, 'Camera Cutout'));
  }
  return {
    features: features,
    message: boxName + ': ' + fmt(dims.length) + 'x' + fmt(dims.width) + 'x' + fmt(dims.height) +
      ' mm, ' + fmt(wall) + ' mm shell open at the ' + openFace + (hasCamera ? ', with camera cutout.' : '.'),
  };
}

function createCylinder(t) {
  if (!/cylind|tube|pipe|\bcan\b|\brod\b|\bdisc\b|\bdisk\b/.test(t)) return null;
  let dia = outerDiameter(t);
  if (dia === null) {
    const r = dimNear(t, 'radius');
    if (r !== null) dia = r * 2;
  }
  if (dia === null) dia = 50;
  let height = dimNear(t, 'height|tall');
  if (height === null) height = dimNear(t, 'length|long');
  if (height === null) height = thickNear(t);
  if (height === null) height = 50;

  const isTube = /tube|pipe/.test(t);
  const axis = /horizontal|lying|along\s*(the\s*)?x\b/.test(t) ? 'horizontal' : 'vertical';
  const name = /pipe/.test(t) ? 'Pipe' : (isTube ? 'Tube' : (/can\b/.test(t) ? 'Can' : 'Cylinder'));
  const features = [
    makeFeature('cylinder', { diameter: dia, height: height, x: 0, y: 0, z: 0, axis: axis }, name),
  ];

  const wantShell = isTube || /shell|hollow|wall|open/.test(t);
  let wall = null;
  if (wantShell) {
    wall = wallThicknessValue(t);
    if (wall === null) wall = 3;
    wall = Math.min(wall, Math.max(0.5, dia / 2 - 0.5));
    features.push(makeFeature('shell', { thickness: wall, openFace: openFaceFromText(t) }, 'Shell'));
  }

  let boreDia = boreDiameter(t);
  if (boreDia === null && /\bhole\b/.test(t)) boreDia = holeDiameter(t);
  if (boreDia !== null) {
    features.push(makeFeature('hole', {
      diameter: boreDia, depth: height, x: 0, y: 0, counterboreDiameter: 0, counterboreDepth: 0,
    }, 'Bore'));
  }

  return {
    features: features,
    message: name + ': Ø' + fmt(dia) + ' mm, ' + fmt(height) + ' mm ' +
      (axis === 'horizontal' ? 'long (horizontal), ' : 'tall, ') +
      (wantShell ? fmt(wall) + ' mm wall shell' + (boreDia !== null ? ' with Ø' + fmt(boreDia) + ' mm through bore.' : '.')
        : (boreDia !== null ? 'Ø' + fmt(boreDia) + ' mm bore.' : 'solid.')),
  };
}

function createPlate(t) {
  if (!/\bplate\b|\bsheet\b|\bpanel\b/.test(t)) return null;
  const dims = boxDimsFromText(t, { length: 100, width: 60, height: 8 });
  const features = [
    makeFeature('box', { length: dims.length, width: dims.width, height: dims.height, x: 0, y: 0, z: 0, rotZ: 0 }, 'Plate'),
  ];

  const wantsFillet = /(round|fillet)/.test(t) && !(/without[^.]*?(fillet|round)/.test(t) || /no\s+fillet/.test(t));
  if (wantsFillet) {
    let r = filletLikeValue(t, 'fillet');
    if (r === null) r = 3;
    const maxR = Math.max(0.5, Math.min(dims.length, dims.width, dims.height) / 2 - 0.5);
    features.push(makeFeature('fillet', { radius: round1(Math.min(r, maxR)), scope: scopeFromText(t) }, 'Fillet'));
  }

  if (/hole|bolt|screw/.test(t)) {
    const holeInfo = countNear(t, 'bolt holes|holes|bolts|screws');
    const count = holeInfo.value !== null ? holeInfo.value : 4;
    const holeDia = holeDiameter(t) !== null ? holeDiameter(t) : 6;
    const inset = insetFromText(t);
    const cb = counterboreFromText(t, holeDia, dims.height);
    const centred = /cent(er|re)d|in the (centre|center|middle)/.test(t);
    const holes = makePlateHoles({
      length: dims.length, width: dims.width, height: dims.height, holeDia: holeDia,
      inset: inset, count: count, centred: centred, countExplicit: holeInfo.explicit,
      depth: dims.height, counterboreDiameter: cb.counterboreDiameter,
      counterboreDepth: cb.counterboreDepth, namePrefix: 'Hole',
    });
    for (const h of holes) features.push(h);
    return {
      features: features,
      message: 'Plate: ' + fmt(dims.length) + 'x' + fmt(dims.width) + 'x' + fmt(dims.height) +
        ' mm with ' + holes.length + 'x Ø' + fmt(holeDia) + ' mm hole(s)' +
        (centred && !holeInfo.explicit ? ' centred' : ' inset ' + fmt(inset !== null ? inset : Math.max(8, holeDia)) + ' mm from the edges') +
        (cb.counterboreDiameter > 0 ? ', counterbored' : '') + '.',
    };
  }

  return {
    features: features,
    message: 'Plate: ' + fmt(dims.length) + 'x' + fmt(dims.width) + 'x' + fmt(dims.height) + ' mm.' +
      (wantsFillet ? ' (fillet added — edit sliders to tune)' : ''),
  };
}

function createBox(t) {
  if (!/box|block|rectang|prism|cube|brick|housing/.test(t)) return null;
  let dims;
  if (/\bcube\b/.test(t) && !tripleDims(t)) {
    const nums = allNumbers(t);
    const side = nums.length > 0 ? nums[0] : 50;
    dims = { length: side, width: side, height: side };
  } else {
    dims = boxDimsFromText(t, { length: 80, width: 50, height: 25 });
  }

  const features = [
    makeFeature('box', { length: dims.length, width: dims.width, height: dims.height, x: 0, y: 0, z: 0, rotZ: 0 }, 'Box'),
  ];
  const parts = ['Box ' + fmt(dims.length) + 'x' + fmt(dims.width) + 'x' + fmt(dims.height) + ' mm'];

  const wantsFillet = /(round|fillet|corner)/.test(t) && !(/without[^.]*?(fillet|round)/.test(t) || /no\s+fillet/.test(t));
  if (wantsFillet) {
    let r = filletLikeValue(t, 'fillet');
    if (r === null) r = 4;
    const maxR = Math.max(0.5, Math.min(dims.length, dims.width, dims.height) / 2 - 0.5);
    r = Math.min(r, maxR);
    features.push(makeFeature('fillet', { radius: round1(r), scope: scopeFromText(t) }, 'Fillet'));
    parts.push('fillet R' + fmt(round1(r)));
  }

  if (/(chamfer|bevel)/.test(t) && !(/without[^.]*?(chamfer|bevel)/.test(t) || /no\s+chamfer/.test(t))) {
    let d = filletLikeValue(t, 'chamfer|bevel');
    if (d === null) d = 2;
    const maxD = Math.max(0.5, Math.min(dims.length, dims.width, dims.height) / 2 - 0.5);
    d = Math.min(d, maxD);
    features.push(makeFeature('chamfer', { distance: round1(d), scope: scopeFromText(t) }, 'Chamfer'));
    parts.push('chamfer ' + fmt(round1(d)) + ' mm');
  }

  if (/hole/.test(t)) {
    const holeInfo = countNear(t, 'holes|bolts');
    const count = holeInfo.value !== null ? holeInfo.value : 1;
    const holeDia = holeDiameter(t) !== null ? holeDiameter(t) : 6;
    let holeDepth = matchNum(t, new RegExp('(?:depth|deep)\\s*(?:of\\s*)?(' + NUM_NC + ')'));
    if (holeDepth === null) holeDepth = matchNum(t, new RegExp('(' + NUM_NC + ')\\s*mm\\s*deep\\b'));
    if (holeDepth === null) holeDepth = dims.height;
    const centred = /cent(er|re)d|in the (centre|center|middle)/.test(t);
    const holes = makePlateHoles({
      length: dims.length, width: dims.width, height: dims.height, holeDia: holeDia,
      inset: insetFromText(t), count: count, centred: centred,
      countExplicit: holeInfo.explicit, depth: holeDepth,
      counterboreDiameter: 0, counterboreDepth: 0, namePrefix: 'Hole',
    });
    for (const h of holes) features.push(h);
    parts.push(holes.length + 'x Ø' + fmt(holeDia) + ' mm hole(s)');
  }

  return { features: features, message: parts.join(', ') + '.' };
}

function createSphere(t) {
  if (!/sphere|ball|globe/.test(t)) return null;
  let dia = genericDiameter(t);
  if (dia === null) {
    const r = dimNear(t, 'radius');
    if (r !== null) dia = r * 2;
  }
  if (dia === null) dia = 40;
  const name = /ball/.test(t) ? 'Ball' : 'Sphere';
  return {
    features: [makeFeature('sphere', { diameter: dia, x: 0, y: 0, z: 0 }, name)],
    message: name + ': Ø' + fmt(dia) + ' mm.',
  };
}

// ---------------------------------------------------------------------------
// Edit-mode handlers (operate on a deep clone; input is never mutated)
// ---------------------------------------------------------------------------

function cloneFeatures(features) {
  if (!Array.isArray(features)) return [];
  try {
    return JSON.parse(JSON.stringify(features));
  } catch (e) {
    return features.map((f) => Object.assign({}, f, { params: Object.assign({}, (f && f.params) || {}) }));
  }
}

function lastIndexOfType(features, type) {
  for (let i = features.length - 1; i >= 0; i--) {
    if (features[i] && features[i].type === type) return i;
  }
  return -1;
}

function handleRemoveEdit(t, feats) {
  const hasVerb = /\b(remove|delete|strip|take out)\b/.test(t);
  const noTarget = /(?:^|\s)(no|without)\s+(?:the\s+)?(fillet|chamfer|bevel|holes?|shell|patterns?)\b/.test(t);
  if (!hasVerb && !noTarget) return null;

  const targets = [];
  if (/holes?\b/.test(t)) targets.push({ type: 'hole', label: 'holes' });
  if (/fillet/.test(t)) targets.push({ type: 'fillet', label: 'fillet' });
  if (/chamfer|bevel/.test(t)) targets.push({ type: 'chamfer', label: 'chamfer' });
  if (/shell/.test(t)) targets.push({ type: 'shell', label: 'shell' });
  if (/pattern/.test(t)) targets.push({ type: 'pattern', label: 'patterns' });
  if (targets.length === 0) return null;

  const kept = feats.filter((f) => !targets.some((tg) =>
    tg.type === 'pattern'
      ? (f.type === 'patternLinear' || f.type === 'patternCircular')
      : f.type === tg.type));
  const labels = targets.map((tg) => tg.label).join(', ');
  if (kept.length === feats.length) {
    return { features: feats, message: 'No ' + labels + ' feature found to remove.', understood: false };
  }
  return { features: kept, message: 'Removed ' + labels + '.', understood: true };
}

function handleHoleSizeEdit(t, feats) {
  if (!/hole|bore|bolts?/.test(t)) return null;
  const hasBigger = /bigger|larger|increase|grow|widen|enlarge/.test(t);
  const hasSmaller = /smaller|reduce|shrink|decrease|narrow/.test(t);
  const byNum = matchNum(t, new RegExp('\\bby\\s*(' + NUM_NC + ')'));
  const eqNum = matchNum(t, new RegExp('\\b(?:to|=)\\s*(' + NUM_NC + ')\\s*(?:mm)?\\s*(?:diameter|dia\\.?)?\\b'));
  let explicit = eqNum;
  // Relative phrasing ("bigger by 2") must win over a diameter grab:
  // holeDiameter's generic fallback would otherwise read the "by 2" as Ø2.
  if (explicit === null && byNum === null && !hasBigger && !hasSmaller) explicit = holeDiameter(t);
  if (!hasBigger && !hasSmaller && explicit === null) return null;

  const holes = feats.filter((f) => f.type === 'hole');
  if (holes.length === 0) {
    return { features: feats, message: 'No hole features to resize — add a hole first.', understood: false };
  }
  let detail = '';
  for (const h of holes) {
    const old = Number(h.params.diameter) || 6;
    let nd;
    if (explicit !== null) nd = explicit;
    else if (/twice|double/.test(t)) nd = old * 2;
    else if (/half/.test(t)) nd = old / 2;
    else {
      const delta = byNum !== null ? byNum : 2;
      nd = old + (hasSmaller ? -delta : delta);
    }
    nd = clampNum(round1(nd), 0.5, 500);
    h.params.diameter = nd;
    if (Number(h.params.counterboreDiameter) > 0) {
      let cb = Number(h.params.counterboreDiameter);
      if (explicit !== null && old > 0) cb = cb * (nd / old);
      else cb = cb + (nd - old);
      if (cb <= nd) cb = nd + 2;
      h.params.counterboreDiameter = round1(clampNum(cb, 0, 500));
    }
    detail = 'Ø' + fmt(nd) + ' mm';
  }
  const verb = explicit !== null ? 'set to ' : (hasSmaller ? 'reduced to ' : 'increased to ');
  return {
    features: feats,
    message: 'Hole diameter ' + verb + detail + ' for ' + holes.length + ' hole(s).',
    understood: true,
  };
}

function handleFilletEdit(t, feats) {
  const hasChamfer = /chamfer|bevel/.test(t);
  const hasFillet = /fillet/.test(t) || (!hasChamfer && /\bround(ed)?\b.*\b(edges?|corners?)\b/.test(t));
  if (!hasFillet && !hasChamfer) return null;

  const isChamfer = hasChamfer && !hasFillet;
  const type = isChamfer ? 'chamfer' : 'fillet';
  const key = isChamfer ? 'distance' : 'radius';
  const label = isChamfer ? 'chamfer' : 'fillet';
  const specified = filletLikeValue(t, isChamfer ? 'chamfer|bevel' : 'fillet');
  const hasAdd = /add|put|apply|create|make/.test(t);
  const hasBigger = /bigger|larger|increase|grow/.test(t);
  const hasSmaller = /smaller|reduce|shrink|decrease/.test(t);
  const idx = lastIndexOfType(feats, type);

  if (specified !== null) {
    if (idx >= 0) {
      feats[idx].params[key] = round1(specified);
      const nm = feats[idx].name || label;
      return { features: feats, message: 'Updated ' + nm + ' to ' + fmt(specified) + ' mm.', understood: true };
    }
    const params = {};
    params[key] = round1(specified);
    params.scope = scopeFromText(t);
    feats.push(makeFeature(type, params, isChamfer ? 'Chamfer' : 'Fillet'));
    return { features: feats, message: 'Added ' + fmt(specified) + ' mm ' + label + '.', understood: true };
  }

  if (hasBigger || hasSmaller) {
    if (idx < 0) {
      return { features: feats, message: 'No ' + label + ' feature to resize.', understood: false };
    }
    const byNum = matchNum(t, new RegExp('\\bby\\s*(' + NUM_NC + ')'));
    const delta = byNum !== null ? byNum : 0.5;
    const old = Number(feats[idx].params[key]) || 0;
    const nv = round1(clampNum(old + (hasSmaller ? -delta : delta), 0, 100));
    feats[idx].params[key] = nv;
    return {
      features: feats,
      message: 'Adjusted ' + ((feats[idx].name) || label) + ' to ' + fmt(nv) + ' mm.',
      understood: true,
    };
  }

  if (hasAdd) {
    if (idx >= 0) {
      return { features: feats, message: 'Design already has a ' + label + ' — give a size to change it.', understood: false };
    }
    const params = {};
    params[key] = 2;
    params.scope = scopeFromText(t);
    feats.push(makeFeature(type, params, isChamfer ? 'Chamfer' : 'Fillet'));
    return { features: feats, message: 'Added a default 2 mm ' + label + ' (adjust with the slider).', understood: true };
  }
  return null;
}

function handleShellEdit(t, feats) {
  if (!/shell|wall/.test(t)) return null;
  const hasAdd = /add|put|apply|create/.test(t);
  const hasBigger = /thicker|bigger|increase|grow/.test(t);
  const hasSmaller = /thinner|smaller|reduce|shrink/.test(t);
  if (!hasAdd && !hasBigger && !hasSmaller) return null;

  const idx = lastIndexOfType(feats, 'shell');
  const explicit = wallThicknessValue(t);
  const byNum = matchNum(t, new RegExp('\\bby\\s*(' + NUM_NC + ')'));

  if (idx < 0) {
    if (!hasAdd) return { features: feats, message: 'No shell feature to resize.', understood: false };
    feats.push(makeFeature('shell', {
      thickness: explicit !== null ? explicit : 2, openFace: openFaceFromText(t),
    }, 'Shell'));
    return { features: feats, message: 'Added a shell, ' + fmt(explicit !== null ? explicit : 2) + ' mm thick.', understood: true };
  }

  const old = Number(feats[idx].params.thickness) || 2;
  let nv;
  if (byNum !== null) nv = old + (hasSmaller ? -byNum : byNum);
  else if (explicit !== null && !hasBigger && !hasSmaller) nv = explicit;
  else if (explicit !== null && (hasAdd || /thickness|wall/.test(t)) && !/\bby\b/.test(t)) nv = explicit;
  else nv = old + (hasSmaller ? -0.5 : 0.5);
  nv = round1(clampNum(nv, 0.5, 50));
  feats[idx].params.thickness = nv;
  return { features: feats, message: 'Shell thickness set to ' + fmt(nv) + ' mm.', understood: true };
}

function handleAddHoleEdit(t, feats) {
  if (!/\bholes?\b|\bbore\b/.test(t)) return null;
  if (!/\b(add|drill|put|create)\b/.test(t)) return null;
  // "add a bigger hole" (resize intent) is handled earlier; only plain adds here.
  if (/bigger|smaller|larger|increase|reduce/.test(t)) return null;

  const boxIdx = lastIndexOfType(feats, 'box');
  const bp = boxIdx >= 0 ? (feats[boxIdx].params || {}) : {};
  const L = Number(bp.length) || 100;
  const W = Number(bp.width) || 60;
  const H = Number(bp.height) || 8;

  const holeInfo = countNear(t, 'holes|bolts');
  let count = holeInfo.value;
  if (count === null) count = /holes\b/.test(t) ? 4 : 1;
  const holeDia = holeDiameter(t) !== null ? holeDiameter(t) : 6;
  const centred = /cent(er|re)d|in the (centre|center|middle)/.test(t);
  const holes = makePlateHoles({
    length: L, width: W, height: H, holeDia: holeDia, inset: insetFromText(t),
    count: count, centred: centred, countExplicit: holeInfo.explicit, depth: H,
    counterboreDiameter: 0, counterboreDepth: 0, namePrefix: 'Hole',
  });
  for (const h of holes) feats.push(h);
  return {
    features: feats,
    message: 'Added ' + holes.length + 'x Ø' + fmt(holeDia) + ' mm hole(s).',
    understood: true,
  };
}

function handleDiameterEdit(t, feats) {
  if (!/diameter|dia\b|ø/.test(t)) return null;
  const hasBigger = /bigger|larger|increase|grow|widen/.test(t);
  const hasSmaller = /smaller|reduce|shrink|decrease|narrow/.test(t);
  const byNum = matchNum(t, new RegExp('\\bby\\s*(' + NUM_NC + ')'));
  const eqNum = matchNum(t, new RegExp('\\b(?:to|=)\\s*(' + NUM_NC + ')\\s*(?:mm)?\\s*(?:diameter|dia\\.?)?\\b'));
  if (!hasBigger && !hasSmaller && eqNum === null) return null;

  let idx = lastIndexOfType(feats, 'cylinder');
  if (idx < 0) idx = lastIndexOfType(feats, 'sphere');
  if (idx < 0) return { features: feats, message: 'No cylinder or sphere to resize.', understood: false };

  const old = Number(feats[idx].params.diameter) || 40;
  let nv;
  if (eqNum !== null) nv = eqNum;
  else if (/twice|double/.test(t)) nv = old * 2;
  else if (/half/.test(t)) nv = old / 2;
  else nv = old + (hasSmaller ? -(byNum !== null ? byNum : 2) : (byNum !== null ? byNum : 2));
  nv = round1(clampNum(nv, 1, 500));
  feats[idx].params.diameter = nv;
  return {
    features: feats,
    message: 'Set ' + ((feats[idx].name) || 'feature') + ' diameter to ' + fmt(nv) + ' mm.',
    understood: true,
  };
}

function directAbsoluteForKey(t, key) {
  const patterns = {
    height: [
      new RegExp('(' + NUM_NC + ')\\s*mm\\s*(?:tall|high)\\b'),
      new RegExp('(?:height|thickness)\\s*(?:is|of|=|:)?\\s*(' + NUM_NC + ')'),
    ],
    width: [
      new RegExp('(' + NUM_NC + ')\\s*mm\\s*wide\\b'),
      new RegExp('width\\s*(?:is|of|=|:)?\\s*(' + NUM_NC + ')'),
    ],
    length: [
      new RegExp('(' + NUM_NC + ')\\s*mm\\s*long\\b'),
      new RegExp('length\\s*(?:is|of|=|:)?\\s*(' + NUM_NC + ')'),
    ],
  }[key] || [];
  for (const re of patterns) {
    const n = matchNum(t, re);
    if (n !== null) return n;
  }
  return null;
}

// "5mm taller" / "3mm shorter" style relative deltas (signed).
function relativeDeltaForKey(t, key) {
  const wordAlt = {
    height: 'taller|higher|thicker|shorter|lower|thinner',
    width: 'wider|narrower',
    length: 'longer|shorter',
  }[key];
  if (!wordAlt) return null;
  const m = t.match(new RegExp('(' + NUM_NC + ')\\s*(?:mm\\s*)?(' + wordAlt + ')\\b'));
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  return /shorter|narrower|lower|thinner/.test(m[2]) ? -n : n;
}

function handleBoxDimEdit(t, feats) {
  const keys = [];
  if (/\b(tall|taller|height|higher|shorter)\b/.test(t)) keys.push('height');
  if (/\b(wide|wider|width)\b/.test(t)) keys.push('width');
  if (/\b(long|longer|length)\b/.test(t)) keys.push('length');
  if (/\b(thick|thicker|thickness)\b/.test(t) && keys.indexOf('height') === -1) keys.push('height');
  if (keys.length === 0) return null;

  const hasCue = /(make|add|increase|decrease|reduce|set|change|grow|shrink|taller|shorter|wider|narrower|thicker|thinner|higher|lower)/.test(t) ||
    (/\d/.test(t) && /\b(height|width|length|thickness)\b/.test(t));
  if (!hasCue) return null;

  let idx = lastIndexOfType(feats, 'box');
  if (idx < 0) idx = lastIndexOfType(feats, 'cylinder');
  if (idx < 0) idx = lastIndexOfType(feats, 'sphere');
  if (idx < 0) idx = lastIndexOfType(feats, 'sketchExtrude');
  if (idx < 0) return { features: feats, message: 'No sized feature to resize.', understood: false };

  const target = feats[idx];
  const byNum = matchNum(t, new RegExp('\\bby\\s*(' + NUM_NC + ')'));
  const addToNum = matchNum(t, new RegExp('\\badd\\s*(' + NUM_NC + ')\\s*(?:mm\\s*)?to\\b'));
  const toNum = matchNum(t, new RegExp('\\b(?:to|=)\\s*(' + NUM_NC + ')\\s*(?:mm)?\\s*(?:tall|wide|long|thick|height|width|length|thickness)?\\b'));
  const isDecrease = /decrease|reduce|shrink|shorter|narrower|thinner|lower/.test(t);

  function paramForKey(key) {
    if (target.type === 'box') return key;
    if (target.type === 'cylinder') return key === 'height' ? 'height' : 'diameter';
    if (target.type === 'sphere') return 'diameter';
    if (target.type === 'sketchExtrude') return key === 'height' ? 'depth' : key;
    return key;
  }

  const applied = [];
  const seenParams = {};
  for (const key of keys) {
    const param = paramForKey(key);
    if (seenParams[param]) continue;
    seenParams[param] = true;
    const old = Number(target.params[param]);
    if (!Number.isFinite(old)) continue;

    let nv = null;
    const relDelta = relativeDeltaForKey(t, key);
    const direct = relDelta !== null ? null : directAbsoluteForKey(t, key);
    if (relDelta !== null) nv = old + relDelta;
    else if (direct !== null) nv = direct;
    else if (addToNum !== null) nv = old + (isDecrease ? -addToNum : addToNum);
    else if (byNum !== null) nv = old + (isDecrease ? -byNum : byNum);
    else if (toNum !== null) nv = toNum;
    else nv = old + (isDecrease ? -1 : 1) * Math.max(1, round1(old * 0.1)); // default: ±10%

    nv = round1(clampNum(nv, 1, 1000));
    target.params[param] = nv;
    applied.push(param + ' ' + fmt(old) + ' -> ' + fmt(nv) + ' mm');
  }

  if (applied.length === 0) return null;
  return {
    features: feats,
    message: 'Updated ' + ((target.name) || 'feature') + ': ' + applied.join(', ') + '.',
    understood: true,
  };
}

function isNewDesignStart(t) {
  if (/^\s*(create|design|generate|build|draw|model)\b/.test(t)) return true;
  return /^\s*make\s+(a|an)\s+(?:[\w-]+\s+){0,3}?(?:l[-\s]*)?(box|plate|bracket|gear|flange|cylinder|enclosure|sphere|block|shell|case|tube|pipe|can)\b/.test(t);
}

// ---------------------------------------------------------------------------
// parsePrompt — public entry point
// ---------------------------------------------------------------------------

/**
 * Parse a prompt into a feature list.
 * - If currentFeatures is non-empty and the prompt reads as an edit, the
 *   edit is applied to a deep clone (input is never mutated).
 * - Otherwise keyword branches build a fresh design.
 * - Unmatched prompts fall back honestly (plain plate, or the unchanged
 *   design when one already exists) with understood:false and guidance.
 */
export function parsePrompt(text, currentFeatures) {
  const hasCurrent = Array.isArray(currentFeatures) && currentFeatures.length > 0;
  const clonedCurrent = cloneFeatures(currentFeatures || []);

  if (typeof text !== 'string' || !text.trim()) {
    return {
      features: hasCurrent ? clonedCurrent : defaultFeatures(),
      message: hasCurrent
        ? 'Describe a change (e.g. "make it taller by 5 mm") or a new part.'
        : 'Describe a part to get started.',
      understood: false,
    };
  }

  const t = text.toLowerCase();

  if (hasCurrent && !isNewDesignStart(t)) {
    const handlers = [
      handleRemoveEdit,
      handleHoleSizeEdit,
      handleFilletEdit,
      handleShellEdit,
      handleAddHoleEdit,
      handleDiameterEdit,
      handleBoxDimEdit,
    ];
    for (const handler of handlers) {
      const res = handler(t, clonedCurrent);
      if (res) return res;
    }
    // No edit matched: fall through to create-mode (a fresh design replaces).
  }

  const branches = [
    createGear,
    createFlange,
    createBracket,
    createShell,
    createCylinder,
    createPlate,
    createBox,
    createSphere,
  ];
  for (const branch of branches) {
    const res = branch(t);
    if (res) return { features: res.features, message: res.message, understood: true };
  }

  if (hasCurrent) {
    return {
      features: clonedCurrent,
      message: 'I didn\'t understand that change. Try "make it taller by 5 mm", "add a 2 mm fillet", ' +
        '"remove the holes", or describe a new part such as "' + EXAMPLE_PROMPTS[3] + '".',
      understood: false,
    };
  }

  const nums = allNumbers(t);
  const L = nums.length > 0 ? nums[0] : 100;
  const W = nums.length > 1 ? nums[1] : 60;
  return {
    features: [makeFeature('box', { length: L, width: W, height: 8, x: 0, y: 0, z: 0, rotZ: 0 }, 'Plate')],
    message: 'I couldn\'t match that description (local keyword parser — no LLM), so I made a plain ' +
      fmt(L) + 'x' + fmt(W) + 'x8 mm plate instead. Try: "' + EXAMPLE_PROMPTS[0] + '" or "' + EXAMPLE_PROMPTS[4] + '".',
    understood: false,
  };
}

// ---------------------------------------------------------------------------
// featuresToCode — readable Replicad-style mirror of the feature list
// ---------------------------------------------------------------------------

function codeNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? String(Math.round(n * 1000) / 1000) : '0';
}

function commentText(s) {
  return String(s === null || s === undefined ? '' : s).replace(/[\r\n]+/g, ' ').replace(/\*\//g, '* /');
}

function translateSuffix(p) {
  const x = Number(p.x) || 0;
  const y = Number(p.y) || 0;
  const z = Number(p.z) || 0;
  if (x === 0 && y === 0 && z === 0) return '';
  return '.translate(' + codeNum(x) + ', ' + codeNum(y) + ', ' + codeNum(z) + ')';
}

/**
 * Render features as readable Replicad-style JS. This is a textual mirror for
 * display/editing in the Code panel — the Feature Tree remains the source of
 * truth, so helper semantics (cad.makeBaseBox, sketchOnPlane, ...) are
 * best-effort approximations of the builder.
 */
export function featuresToCode(features) {
  const list = Array.isArray(features) ? features : [];
  const lines = [];
  lines.push('// OpenCadX design — generated from features (edit in Code panel & Run to override)');
  lines.push('// Note: the Feature Tree is the source of truth; this is a readable Replicad-style mirror.');
  lines.push('const main = (cad) => {');

  let emittedSolid = false;

  function ensureSolid() {
    if (!emittedSolid) {
      lines.push('  let solid = cad.makeBaseBox(100, 60, 8); // fallback base');
      emittedSolid = true;
    }
  }

  function addSolidExpr(expr, op, comment) {
    const suffix = comment ? ' // ' + commentText(comment) : '';
    if (!emittedSolid) {
      lines.push('  let solid = ' + expr + ';' + suffix);
      emittedSolid = true;
    } else if (op === 'cut') {
      lines.push('  solid = solid.cut(' + expr + ');' + suffix);
    } else {
      lines.push('  solid = solid.fuse(' + expr + ');' + suffix);
    }
  }

  for (const f of list) {
    if (!f || typeof f !== 'object') continue;
    const type = String(f.type || 'unknown');
    const name = commentText(f.name || type) || type;
    const p = (f.params && typeof f.params === 'object') ? f.params : {};

    if (f.suppressed) {
      lines.push('  // skipped (suppressed): ' + name + ' [' + type + ']');
      continue;
    }

    switch (type) {
      case 'box': {
        let expr = 'cad.makeBaseBox(' + codeNum(p.length) + ', ' + codeNum(p.width) + ', ' + codeNum(p.height) + ')';
        expr += translateSuffix(p);
        if (Number(p.rotZ)) expr += '.rotate(0, 0, ' + codeNum(p.rotZ) + ')';
        addSolidExpr(expr, 'fuse', name);
        break;
      }
      case 'cylinder': {
        const r = (Number(p.diameter) || 0) / 2;
        let expr = 'cad.makeCylinder(' + codeNum(r) + ', ' + codeNum(p.height) + ')';
        expr += translateSuffix(p);
        addSolidExpr(expr, 'fuse', name + (p.axis === 'horizontal' ? ' (horizontal axis)' : ''));
        break;
      }
      case 'sphere': {
        const r = (Number(p.diameter) || 0) / 2;
        const expr = 'cad.makeSphere(' + codeNum(r) + ')' + translateSuffix(p);
        addSolidExpr(expr, 'fuse', name);
        break;
      }
      case 'sketchExtrude': {
        const plane = JSON.stringify(String(p.plane || 'XY'));
        let expr = 'cad.sketchOnPlane(' + plane + ')';
        if (p.profile === 'circle') {
          const rv = Number(p.radius) > 0 ? Number(p.radius) : ((Number(p.outerRadius) || 0) / 2 || 10);
          expr += '.circle(' + codeNum(rv) + ')';
        } else if (p.profile === 'polygon') {
          let pts = null;
          if (Array.isArray(p.points)) {
            pts = [];
            for (const pt of p.points) {
              if (Array.isArray(pt) && pt.length >= 2 && Number.isFinite(Number(pt[0])) && Number.isFinite(Number(pt[1]))) {
                pts.push([Number(pt[0]), Number(pt[1])]);
              }
            }
            if (pts.length < 3) pts = null;
          }
          expr += pts
            ? '.polygonPoints(' + JSON.stringify(pts) + ')'
            : '.polygon(' + codeNum(p.sides) + ', ' + codeNum(p.outerRadius) + ')';
        } else {
          expr += '.rect(' + codeNum(p.length) + ', ' + codeNum(p.width) + ')';
        }
        expr += '.extrude(' + codeNum(p.depth) + ')';
        const off = Number(p.offset) || 0;
        const tx = Number(p.x) || 0;
        const ty = Number(p.y) || 0;
        if (tx !== 0 || ty !== 0 || off !== 0) {
          expr += '.translate(' + codeNum(tx) + ', ' + codeNum(ty) + ', ' + codeNum(off) + ')';
        }
        const dirNote = p.direction && p.direction !== 'positive' ? ' (' + p.direction + ')' : '';
        addSolidExpr(expr, p.operation === 'cut' ? 'cut' : 'fuse', name + dirNote);
        break;
      }
      case 'revolve': {
        const expr = 'cad.makeRevolve(' + codeNum(p.innerRadius) + ', ' + codeNum(p.outerRadius) +
          ', ' + codeNum(p.height) + ', ' + codeNum(p.angle) + ')';
        addSolidExpr(expr, 'fuse', name);
        break;
      }
      case 'hole': {
        ensureSolid();
        const r = (Number(p.diameter) || 0) / 2;
        const depth = Number(p.depth) || 0;
        const expr = 'cad.makeCylinder(' + codeNum(r) + ', ' + codeNum(depth) + ')' +
          '.translate(' + codeNum(p.x) + ', ' + codeNum(p.y) + ', 0)';
        lines.push('  solid = solid.cut(' + expr + '); // ' + name);
        const cbR = (Number(p.counterboreDiameter) || 0) / 2;
        const cbD = Number(p.counterboreDepth) || 0;
        if (cbR > 0 && cbD > 0) {
          lines.push('  solid = solid.cut(cad.makeCylinder(' + codeNum(cbR) + ', ' + codeNum(cbD) +
            ').translate(' + codeNum(p.x) + ', ' + codeNum(p.y) + ', ' + codeNum(depth - cbD) +
            ')); // counterbore for ' + name);
        }
        break;
      }
      case 'fillet': {
        ensureSolid();
        lines.push('  solid = solid.fillet(' + codeNum(p.radius) + '); // ' + name + ' (scope: ' + commentText(p.scope || 'all') + ')');
        break;
      }
      case 'chamfer': {
        ensureSolid();
        lines.push('  solid = solid.chamfer(' + codeNum(p.distance) + '); // ' + name + ' (scope: ' + commentText(p.scope || 'all') + ')');
        break;
      }
      case 'shell': {
        ensureSolid();
        lines.push('  solid = solid.shell(' + codeNum(p.thickness) + '); // ' + name + ' (open: ' + commentText(p.openFace || 'top') + ')');
        break;
      }
      case 'patternLinear': {
        ensureSolid();
        lines.push('  // patternLinear mirror: ' + name);
        lines.push('  solid = cad.patternLinear(solid, ' + codeNum(p.count) + ', ' + codeNum(p.dx) + ', ' + codeNum(p.dy) + ', ' + codeNum(p.dz) + ');');
        break;
      }
      case 'patternCircular': {
        ensureSolid();
        lines.push('  // patternCircular mirror: ' + name);
        lines.push('  solid = cad.patternCircular(solid, ' + codeNum(p.count) + ', ' + codeNum(p.totalAngle) + ');');
        break;
      }
      case 'code': {
        ensureSolid();
        lines.push('  // Code feature: ' + name + ' (' + commentText(p.operation || 'add') + ')');
        const codeText = typeof p.code === 'string' ? p.code : '';
        if (codeText.trim()) {
          for (const line of codeText.split(/\r?\n/)) lines.push('  ' + line);
        } else {
          lines.push('  // (empty code feature)');
        }
        break;
      }
      default: {
        lines.push('  // Unsupported feature type "' + commentText(type) + '" (' + name + ') — skipped in code mirror');
        break;
      }
    }
  }

  if (!emittedSolid) {
    lines.push('  let solid = cad.makeBaseBox(100, 60, 8); // fallback base');
  }
  lines.push('  return solid;');
  lines.push('};');
  return lines.join('\n');
}
