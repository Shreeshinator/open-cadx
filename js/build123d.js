// OpenCadX feature-tree -> build123d (Python) translator.
// Pure string builder: no imports, no DOM. Mirrors js/design-build.js
// semantics + js/prompt.js centre convention (box/cylinder/sphere centres
// at x,y,z; build123d primitives are centred by default).
//
// Verified against build123d 0.15.0 (python3, /tmp/opencode/x*.py):
// - bd.Pos(x,y,z)*bd.Box/Cylinder/Sphere: centred primitives, Pos locates.
// - Rotation kwargs are CAPITAL: bd.Rot(Z=deg), bd.Rot(Y=90), bd.Rot(X=90)
//   (lowercase z=/y=/x= raises TypeError in 0.15). Rot * located shape
//   rotates about the global origin (position rotates too) - bbox-tested.
// - bd.extrude(profile, amount=depth) extrudes +Z from a centred profile;
//   amount=-depth goes -Z; amount=depth/2 with both=True is symmetric.
//   Pos(x,y,offset)*extrude(...) places the profile centre on its plane.
//   XZ plane = bd.Rot(X=90)*local; YZ = bd.Rot(Z=90)*(bd.Rot(X=90)*local)
//   (both bbox-tested against Plane.XZ/YZ locations).
// - Polygon points: bd.extrude(bd.Polygon(bd.Vector(x,y,0), ...), amount=..)
//   and bd.RegularPolygon(radius, side_count) both run; we emit explicit
//   Vector points (regular sides computed in JS) so patterns can reuse
//   the expression. RectangleRounded(w,h,r) extrudes too.
// - Partial revolve: bd.revolve(face, axis=bd.Axis.Z, revolution_arc=deg)
//   with face = Rot(X=90)*(Pos((inner+outer)/2, h/2, 0)*Rectangle(...))
//   runs (incl. inner=0); full 360 ring = centred outer cylinder minus
//   centred inner cylinder.
// - result.edges().filter_by(bd.Axis.Z) (vertical) and
//   result.edges().group_by(bd.Axis.Z)[-1] (top) exist; bd.fillet/bd.chamfer run.
// - Shell: there is no bd.shell() function in 0.15; result.hollow(faces,
//   thickness=-t) shells INWARD preserving the bbox (positive expands).
//   faces().filter_by(Axis.Z)[-1:] = top, [0:1] = bottom, Axis.Y[0:1] = front.

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Format a number trimmed to 4 decimals (no trailing-zero noise). */
function n4(value) {
  const r = Math.round(num(value) * 10000) / 10000;
  return String(r === 0 ? 0 : r);
}

function normalizeOp(op, fallback = 'add') {
  const o = String(op ?? '').trim().toLowerCase();
  if (['add', 'fuse', 'union', 'join'].includes(o)) return 'add';
  if (['cut', 'subtract', 'sub', 'difference', 'remove'].includes(o)) return 'cut';
  if (['intersect', 'intersection', 'common'].includes(o)) return 'intersect';
  return fallback;
}

function opSymbol(op) {
  return op === 'cut' ? '-' : op === 'intersect' ? '&' : '+';
}

/** True for Python build123d code (contains bd. or the import). */
function looksLikePython(code) {
  return typeof code === 'string' && (code.includes('bd.') || code.includes('import build123d'));
}

function firstNum(...values) {
  for (const v of values) {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

function cleanComment(s) {
  return String(s ?? '').replace(/\s*\n\s*/g, ' ').replace(/[^\x20-\x7e]/g, ' ').trim();
}

/** Regular-polygon points (first vertex at angle 0), 4-decimal JS numbers. */
function regularPoints(radius, sides) {
  const pts = [];
  for (let i = 0; i < sides; i++) {
    const a = (2 * Math.PI * i) / sides;
    pts.push([num(Math.cos(a) * radius), num(Math.sin(a) * radius)]);
  }
  return pts;
}

/** Sanitise explicit polygon points like design-build (drop dupes/closing point). */
function sanitizePoints(value) {
  if (!Array.isArray(value)) return null;
  const raw = value.map((pt) =>
    Array.isArray(pt) ? [num(pt[0]), num(pt[1])] : [num(pt && pt.x), num(pt && pt.y)]);
  const pts = [];
  for (const pt of raw) {
    const prev = pts[pts.length - 1];
    if (!prev || Math.abs(prev[0] - pt[0]) > 1e-9 || Math.abs(prev[1] - pt[1]) > 1e-9) pts.push(pt);
  }
  if (pts.length > 1 &&
      Math.abs(pts[0][0] - pts[pts.length - 1][0]) <= 1e-9 &&
      Math.abs(pts[0][1] - pts[pts.length - 1][1]) <= 1e-9) {
    pts.pop();
  }
  return pts.length >= 3 ? pts : null;
}

/**
 * Translate a feature list (js/prompt.js shapes) into a complete build123d
 * script defining `result`. If any (non-suppressed) code feature holds
 * Python code, that code is returned verbatim as the whole design
 * (documented simplification); JS code features are skipped with a comment.
 */
export function featuresToPython(features) {
  const list = Array.isArray(features) ? features : [];

  for (const f of list) {
    if (!f || typeof f !== 'object' || f.suppressed) continue;
    const p = f.params ?? {};
    if (String(f.type) === 'code' && looksLikePython(p.code ?? f.code)) {
      return String(p.code ?? f.code).replace(/\s+$/, '') + '\n';
    }
  }

  const lines = ['import build123d as bd', 'import math'];
  let hasResult = false;
  let lastExpr = null; // previous standalone expression (for patterns)
  let lastOp = 'add';

  const emitBoolean = (expr, op) => {
    lines.push(`result = result ${opSymbol(op)} ${expr}`);
  };
  const emitStandalone = (expr, op) => {
    if (!hasResult && op === 'add') {
      lines.push(`result = ${expr}`);
    } else {
      emitBoolean(expr, op);
    }
    hasResult = true;
    lastExpr = expr;
    lastOp = op;
  };
  const emitRaise = (msg) => {
    lines.push(`raise RuntimeError(${JSON.stringify(String(msg))})`);
  };

  list.forEach((feature, idx) => {
    if (!feature || typeof feature !== 'object') return;
    const p = feature.params ?? {};
    const typeAliases = {
      sketchextrude: 'sketchExtrude', sketch: 'sketchExtrude',
      patternlinear: 'patternLinear', patterncircular: 'patternCircular',
    };
    const typeRaw = String(feature.type ?? '').trim();
    const type = typeAliases[typeRaw.toLowerCase()] ?? typeRaw;
    const label = cleanComment(feature.name || feature.id || `feature ${idx + 1}`);
    if (feature.suppressed || p.suppressed) {
      lines.push(`# ${idx + 1}. ${label} (${type}) - skipped (suppressed)`);
      return;
    }
    lines.push(`# ${idx + 1}. ${label} (${type})`);
    const opOf = (fallback) => normalizeOp(p.operation ?? feature.operation, fallback);

    if (type === 'box') {
      const rotZ = num(p.rotZ);
      const core = `bd.Box(${n4(p.length)}, ${n4(p.width)}, ${n4(p.height)})`;
      const placed = rotZ
        ? `bd.Pos(${n4(p.x)}, ${n4(p.y)}, ${n4(p.z)}) * (bd.Rot(Z=${n4(rotZ)}) * ${core})`
        : `bd.Pos(${n4(p.x)}, ${n4(p.y)}, ${n4(p.z)}) * ${core}`;
      emitStandalone(placed, opOf('add'));
    } else if (type === 'cylinder') {
      const r = firstNum(p.radius, p.diameter !== undefined ? num(p.diameter) / 2 : undefined);
      const core = `bd.Cylinder(${n4(r)}, ${n4(p.height)})`;
      const rawAxis = String(p.axis ?? 'Z').toUpperCase();
      const axis = rawAxis === 'VERTICAL' ? 'Z' : rawAxis === 'HORIZONTAL' ? 'X' : rawAxis;
      const at = (inner) => `bd.Pos(${n4(p.x)}, ${n4(p.y)}, ${n4(p.z)}) * ${inner}`;
      let expr;
      if (axis === 'X') expr = at(`(bd.Rot(Y=90) * ${core})`);
      else if (axis === 'Y') expr = at(`(bd.Rot(X=90) * ${core})`);
      else if (axis === 'Z') expr = at(core);
      else { emitRaise(`unsupported cylinder axis "${p.axis}"`); return; }
      emitStandalone(expr, opOf('add'));
    } else if (type === 'sphere') {
      const r = firstNum(p.radius, p.diameter !== undefined ? num(p.diameter) / 2 : undefined);
      emitStandalone(`bd.Pos(${n4(p.x)}, ${n4(p.y)}, ${n4(p.z)}) * bd.Sphere(${n4(r)})`, opOf('add'));
    } else if (type === 'sketchExtrude') {
      const plane = String(p.plane ?? 'XY').toUpperCase();
      if (!['XY', 'XZ', 'YZ'].includes(plane)) { emitRaise(`unsupported sketch plane "${p.plane}"`); return; }
      const profile = String(p.profile ?? 'rectangle').toLowerCase();
      const depth = Math.abs(num(p.depth, 10));
      let profileExpr = null;
      if (profile === 'circle') {
        const r = firstNum(p.radius, p.outerRadius, p.diameter !== undefined ? num(p.diameter) / 2 : undefined);
        profileExpr = `bd.Circle(${n4(r)})`;
      } else if (profile === 'polygon') {
        let pts = sanitizePoints(p.points);
        if (!pts) {
          const r = firstNum(p.outerRadius, p.radius, 10) || 10;
          const sides = Math.max(3, Math.round(num(p.sides, 6)) || 6);
          pts = regularPoints(r, sides);
        }
        const vecs = pts.map(([px, py]) => `bd.Vector(${n4(px)}, ${n4(py)}, 0)`).join(', ');
        profileExpr = `bd.Polygon(${vecs})`;
      } else if (profile === 'rectangle') {
        const cr = num(p.cornerR);
        profileExpr = cr > 0
          ? `bd.RectangleRounded(${n4(p.length)}, ${n4(p.width)}, ${n4(cr)})`
          : `bd.Rectangle(${n4(p.length)}, ${n4(p.width)})`;
      } else {
        emitRaise(`unsupported sketch profile "${p.profile}"`);
        return;
      }
      const direction = String(p.direction ?? 'positive').toLowerCase();
      let amount;
      if (direction === 'negative') amount = `amount=-${n4(depth)}`;
      else if (direction === 'symmetric') amount = `amount=${n4(depth / 2)}, both=True`;
      else amount = `amount=${n4(depth)}`;
      const local = `bd.Pos(${n4(p.x)}, ${n4(p.y)}, ${n4(p.offset)}) * bd.extrude(${profileExpr}, ${amount})`;
      let expr;
      if (plane === 'XZ') expr = `bd.Rot(X=90) * (${local})`;
      else if (plane === 'YZ') expr = `bd.Rot(Z=90) * (bd.Rot(X=90) * (${local}))`;
      else expr = local;
      emitStandalone(expr, opOf('add'));
    } else if (type === 'revolve') {
      const outer = firstNum(p.outerRadius, p.radius);
      const inner = num(p.innerRadius);
      const h = num(p.height);
      const angle = num(p.angle, 360);
      let expr;
      if (angle >= 360) {
        // Full ring: centred cylinders (centred at z=h/2, matching the
        // browser z 0..h placement); inner cylinder is oversized to cover.
        const cz = n4(h / 2);
        expr = inner > 0
          ? `(bd.Pos(0, 0, ${cz}) * bd.Cylinder(${n4(outer)}, ${n4(h)}) - bd.Pos(0, 0, ${cz}) * bd.Cylinder(${n4(inner)}, ${n4(h + 2)}))`
          : `bd.Pos(0, 0, ${cz}) * bd.Cylinder(${n4(outer)}, ${n4(h)})`;
      } else if (angle <= 0) {
        emitRaise('revolve requires positive angle');
        return;
      } else {
        lines.push('# verified: bd.revolve(face, axis=bd.Axis.Z, revolution_arc=...) on an XZ profile');
        const cx = n4((inner + outer) / 2);
        const face = `bd.Rot(X=90) * (bd.Pos(${cx}, ${n4(h / 2)}, 0) * bd.Rectangle(${n4(outer - inner)}, ${n4(h)}))`;
        expr = `bd.revolve(${face}, axis=bd.Axis.Z, revolution_arc=${n4(angle)})`;
      }
      emitStandalone(expr, opOf('add'));
    } else if (type === 'hole') {
      const tool = `_tool${idx}`;
      const r = num(p.diameter) / 2;
      const depth = num(p.depth);
      lines.push('_top = result.bounding_box().max.Z');
      lines.push('_bottom = result.bounding_box().min.Z');
      lines.push('_midZ = (_top + _bottom) / 2');
      if (depth > 0) {
        lines.push(`${tool} = bd.Pos(${n4(p.x)}, ${n4(p.y)}, _top - ${n4(depth / 2)} + 1) * bd.Cylinder(${n4(r)}, ${n4(depth + 2)})`);
      } else {
        lines.push(`${tool} = bd.Pos(${n4(p.x)}, ${n4(p.y)}, _midZ) * bd.Cylinder(${n4(r)}, (_top - _bottom) + 4)`);
      }
      const cbD = num(p.counterboreDiameter);
      const cbDepth = num(p.counterboreDepth);
      if (cbD > 0 && cbDepth > 0) {
        lines.push(`${tool} = ${tool} + bd.Pos(${n4(p.x)}, ${n4(p.y)}, _top - ${n4(cbDepth / 2)} + 0.5) * bd.Cylinder(${n4(cbD / 2)}, ${n4(cbDepth + 1)})`);
      }
      emitStandalone(tool, opOf('cut'));
    } else if (type === 'fillet' || type === 'chamfer') {
      const isFillet = type === 'fillet';
      const val = isFillet ? num(p.radius) : num(p.distance, num(p.radius));
      const scope = String(p.scope ?? 'all').toLowerCase();
      let edges;
      if (scope === 'vertical') edges = 'result.edges().filter_by(bd.Axis.Z)';
      else if (scope === 'top') edges = 'result.edges().group_by(bd.Axis.Z)[-1]';
      else if (scope === 'bottom') edges = 'result.edges().group_by(bd.Axis.Z)[0]';
      else {
        if (scope !== 'all' && scope !== '') lines.push(`# unsupported ${type} scope "${p.scope}" - falling back to all edges`);
        edges = 'result.edges()';
      }
      lines.push(isFillet
        ? `result = bd.fillet(${edges}, radius=${n4(val)})`
        : `result = bd.chamfer(${edges}, length=${n4(val)})`);
      hasResult = true;
    } else if (type === 'shell') {
      const openFace = String(p.openFace ?? 'top').toLowerCase();
      let faces;
      if (openFace === 'bottom') faces = 'result.faces().filter_by(bd.Axis.Z)[0:1]';
      else if (openFace === 'front') faces = 'result.faces().filter_by(bd.Axis.Y)[0:1]';
      else if (openFace === 'back') faces = 'result.faces().filter_by(bd.Axis.Y)[-1:]';
      else {
        if (openFace !== 'top') lines.push(`# unsupported shell openFace "${p.openFace}" - falling back to top`);
        faces = 'result.faces().filter_by(bd.Axis.Z)[-1:]';
      }
      // Verified: hollow() with negative thickness shells inward (bbox preserved).
      lines.push(`result = result.hollow(${faces}, thickness=-${n4(p.thickness)})`);
      hasResult = true;
    } else if (type === 'patternLinear') {
      if (!lastExpr) { emitRaise('patternLinear requires a previous non-pattern feature'); return; }
      const count = Math.max(1, Math.round(num(p.count, 1)));
      for (let k = 1; k < count; k++) {
        emitBoolean(`bd.Pos(${n4(num(p.dx) * k)}, ${n4(num(p.dy) * k)}, ${n4(num(p.dz) * k)}) * (${lastExpr})`, lastOp);
      }
      hasResult = true;
    } else if (type === 'patternCircular') {
      if (!lastExpr) { emitRaise('patternCircular requires a previous non-pattern feature'); return; }
      const count = Math.max(1, Math.round(num(p.count, 1)));
      const total = num(p.totalAngle, 360);
      // Full circle: even spacing (no coincident copy at 360). Partial arc:
      // copies span the arc inclusively (mirrors design-build).
      const step = count > 1 ? (Math.abs(total) >= 360 ? total / count : total / (count - 1)) : 0;
      for (let k = 1; k < count; k++) {
        emitBoolean(`bd.Rot(Z=${n4(step * k)}) * (${lastExpr})`, lastOp);
      }
      hasResult = true;
    } else if (type === 'code') {
      lines.push('# JS code feature skipped in build123d translation (browser kernel only)');
    } else {
      emitRaise(`unknown feature type "${typeRaw || '(missing)'}"`);
      return;
    }
  });

  if (!hasResult) {
    lines.push('# no solid result was built');
    emitRaise('featuresToPython: no solid features (empty design, all suppressed, or only JS code features)');
  }
  return lines.join('\n') + '\n';
}
