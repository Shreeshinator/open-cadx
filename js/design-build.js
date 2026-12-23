// Feature-tree -> Replicad (OpenCascade WASM) builder.
//
// API notes verified against vendor/replicad/dist/replicad.d.ts (1.2.2):
// - The vendored module has NO default export, so a namespace import is used.
// - Sketch.extrude(distance, { extrusionDirection, ... }) has no `both`
//   option; symmetric extrusion is built as half depth + translate back.
// - Shape.translate/rotate DELETE the source wrapper and return a new shape
//   (verified in replicad.js); fuse/cut/intersect/fillet/chamfer/shell do not.
// - shape.boundingBox.bounds is [[min],[max]] (plain arrays), not {min,max}.
import * as defaultCad from "../vendor/replicad/dist/replicad.js";

const PLANE_NORMALS = {
  XY: [0, 0, 1],
  XZ: [0, -1, 0],
  YZ: [1, 0, 0],
};

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function safeDelete(obj) {
  try {
    if (obj && typeof obj.delete === "function") obj.delete();
  } catch {
    // best effort; WrappingObj.delete() is idempotent in replicad
  }
}

function pointToArray(p) {
  if (!p) return [0, 0, 0];
  if (Array.isArray(p)) return [num(p[0]), num(p[1]), num(p[2])];
  if (typeof p.toTuple === "function") {
    try {
      const t = p.toTuple();
      return [num(t[0]), num(t[1]), num(t[2])];
    } catch {
      // fall through
    }
  }
  if (typeof p.X === "function" && typeof p.Y === "function") {
    try {
      return [num(p.X()), num(p.Y()), num(p.Z())];
    } catch {
      // fall through
    }
  }
  return [num(p.x), num(p.y), num(p.z)];
}

// Normalise a shape's BoundingBox to plain {min:[x,y,z], max:[x,y,z]}.
// Handles .bounds ([[min],[max]]), .min/.max, and .center+width/height/depth.
function plainBbox(shape) {
  let bb = null;
  try {
    bb = shape ? shape.boundingBox : null;
    if (bb) {
      if (Array.isArray(bb.bounds) && bb.bounds.length >= 2) {
        return { min: pointToArray(bb.bounds[0]), max: pointToArray(bb.bounds[1]) };
      }
      if (bb.min && bb.max) {
        return { min: pointToArray(bb.min), max: pointToArray(bb.max) };
      }
      if (Array.isArray(bb.center) || bb.center) {
        const c = pointToArray(bb.center);
        const w = num(bb.width);
        const h = num(bb.height);
        const d = num(bb.depth);
        return {
          min: [c[0] - w / 2, c[1] - h / 2, c[2] - d / 2],
          max: [c[0] + w / 2, c[1] + h / 2, c[2] + d / 2],
        };
      }
    }
  } catch {
    // fall through to the zero box below
  } finally {
    safeDelete(bb);
  }
  return { min: [0, 0, 0], max: [0, 0, 0] };
}

function bboxFromVertices(vertices) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i + 2 < vertices.length; i += 3) {
    for (let a = 0; a < 3; a += 1) {
      const v = vertices[i + a];
      if (v < min[a]) min[a] = v;
      if (v > max[a]) max[a] = v;
    }
  }
  if (!Number.isFinite(min[0])) return { min: [0, 0, 0], max: [0, 0, 0] };
  return { min, max };
}

export function cadNamespace(cad) {
  return cad || defaultCad;
}

function normalizeOp(op, fallback = "add") {
  const o = String(op ?? "").trim().toLowerCase();
  if (["add", "fuse", "union", "join"].includes(o)) return "add";
  if (["cut", "subtract", "sub", "difference", "remove"].includes(o)) return "cut";
  if (["intersect", "intersection", "common"].includes(o)) return "intersect";
  return fallback;
}

function applyBoolean(solid, tool, op) {
  let out;
  if (op === "cut") out = solid.cut(tool);
  else if (op === "intersect") out = solid.intersect(tool);
  else out = solid.fuse(tool);
  if (!out || typeof out.mesh !== "function") {
    throw new Error("boolean operation did not produce a 3D shape");
  }
  return out;
}

/**
 * Build a shape from user code. Supports a `main(cad)` function or a
 * top-level `return <shape>` snippet. The whole replicad namespace is
 * passed as `cad`.
 */
export function buildCode(code, cad) {
  const ns = cadNamespace(cad);
  if (typeof code !== "string" || !code.trim()) {
    throw new Error("buildCode: code must be a non-empty string");
  }
  let result;
  try {
    if (/function\s+main\b/.test(code) || /\bmain\s*=(?!=)/.test(code)) {
      result = new Function("cad", code + "\n;return main(cad);")(ns);
    } else {
      result = new Function("cad", code)(ns);
    }
  } catch (e) {
    throw new Error(`buildCode failed: ${e && e.message ? e.message : String(e)}`);
  }
  if (!result || typeof result.mesh !== "function") {
    throw new Error("buildCode: result is not a Replicad shape (missing mesh())");
  }
  return result;
}

export function shapeToMesh(shape, cad) {
  if (!shape || typeof shape.mesh !== "function") {
    throw new Error("shapeToMesh: shape has no mesh()");
  }
  const ns = cadNamespace(cad);
  const opts = { tolerance: 0.08, angularTolerance: 0.4 };
  const m = shape.mesh(opts) || {};
  const vertices = Array.from(m.vertices ?? []);
  const normals = Array.from(m.normals ?? []);
  const triangles = Array.from(m.triangles ?? []);
  let edgeLines = [];
  try {
    if (typeof shape.meshEdges === "function") {
      const e = shape.meshEdges(opts);
      edgeLines = Array.from((e && e.lines) ?? []);
    }
  } catch {
    edgeLines = [];
  }
  let bbox = plainBbox(shape);
  const bboxIsZero =
    bbox.min.every((v) => v === 0) && bbox.max.every((v) => v === 0);
  if (bboxIsZero && vertices.length >= 3) bbox = bboxFromVertices(vertices);
  let volume = 0;
  try {
    if (ns && typeof ns.measureVolume === "function") {
      volume = num(ns.measureVolume(shape), 0);
    }
  } catch {
    volume = 0;
  }
  if (!volume) {
    try {
      if (typeof shape.volume === "function") volume = num(shape.volume(), 0);
    } catch {
      volume = 0;
    }
  }
  return { vertices, normals, triangles, edgeLines, bbox, volume };
}

function flattenPaths(drawing) {
  try {
    if (!drawing || typeof drawing.toSVGPaths !== "function") return [];
    const p = drawing.toSVGPaths();
    if (typeof p === "string") return p ? [p] : [];
    if (Array.isArray(p)) {
      // Drawing -> string[], Blueprints -> string[][]; flatten one level.
      return p.flatMap((item) =>
        Array.isArray(item) ? item.map((s) => String(s)) : [String(item)]
      );
    }
  } catch {
    return [];
  }
  return [];
}

function normalizeVec(v) {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (!len) return [0, 0, 1];
  return [v[0] / len, v[1] / len, v[2] / len];
}

/**
 * Hidden-line projected SVG paths for front/top/right/iso views.
 * Camera sits at bbox centre + direction * (diag * 2), then lookAt().
 * NOTE: assumes ProjectionCamera direction = eye offset direction, as
 * set by lookAt(). See integration-phase visual check.
 */
export function projectShape(shape, cad) {
  const ns = cadNamespace(cad);
  if (!shape || typeof shape.mesh !== "function") {
    throw new Error("projectShape: shape has no mesh()");
  }
  const bbox = plainBbox(shape);
  const centre = [
    (bbox.min[0] + bbox.max[0]) / 2,
    (bbox.min[1] + bbox.max[1]) / 2,
    (bbox.min[2] + bbox.max[2]) / 2,
  ];
  const diag = Math.hypot(
    bbox.max[0] - bbox.min[0],
    bbox.max[1] - bbox.min[1],
    bbox.max[2] - bbox.min[2]
  );
  const dist = diag > 0 ? diag * 2 : 10;
  const defs = {
    front: [0, -1, 0],
    top: [0, 0, 1],
    right: [1, 0, 0],
    iso: [1, -1, 1],
  };
  const views = {};
  for (const name of Object.keys(defs)) {
    try {
      const dir = normalizeVec(defs[name]);
      const pos = centre.map((c, i) => c + dir[i] * dist);
      let camera = null;
      try {
        camera = new ns.ProjectionCamera(pos, dir);
        try {
          camera.lookAt(shape);
        } catch {
          camera.lookAt(centre);
        }
        const proj = ns.drawProjection(shape, camera);
        const visible = flattenPaths(proj && proj.visible);
        const hidden = flattenPaths(proj && proj.hidden);
        let viewBox = "";
        try {
          if (proj && proj.visible && typeof proj.visible.toSVGViewBox === "function") {
            viewBox = proj.visible.toSVGViewBox(0);
          }
        } catch {
          viewBox = "";
        }
        if (!viewBox) {
          try {
            if (proj && proj.hidden && typeof proj.hidden.toSVGViewBox === "function") {
              viewBox = proj.hidden.toSVGViewBox(0);
            }
          } catch {
            viewBox = "";
          }
        }
        views[name] = { visible, hidden, viewBox: String(viewBox ?? "") };
      } finally {
        safeDelete(camera);
      }
    } catch {
      views[name] = { visible: [], hidden: [], viewBox: "" };
    }
  }
  return { views };
}

// --- standalone feature builders -------------------------------------------

function buildBox(p, ns) {
  const length = num(p.length);
  const width = num(p.width);
  const height = num(p.height);
  if (length <= 0 || width <= 0 || height <= 0) {
    throw new Error("box requires positive length/width/height");
  }
  // makeBaseBox: centred in X/Y, base at z=0.
  // Feature convention (matches js/prompt.js): (x,y,z) is the box CENTRE.
  let s = ns.makeBaseBox(length, width, height);
  const rotZ = num(p.rotZ);
  // Rotate about the vertical centre axis first, then place centre at (x,y,z).
  if (rotZ) s = s.rotate(rotZ, [0, 0, 0], [0, 0, 1]);
  const x = num(p.x);
  const y = num(p.y);
  const z = num(p.z);
  s = s.translate(x, y, z - height / 2);
  return s;
}

function buildCylinder(p, ns) {
  const r = num(p.radius, num(p.diameter) / 2);
  const h = num(p.height);
  if (r <= 0 || h <= 0) throw new Error("cylinder requires positive diameter/height");
  // Feature convention (matches js/prompt.js): (x,y,z) is the cylinder
  // CENTRE. Axis vocabulary: "Z"/"vertical", "X"/"horizontal", "Y".
  let s = ns.makeCylinder(r, h);
  const rawAxis = String(p.axis ?? "Z").toUpperCase();
  const axis = rawAxis === "VERTICAL" ? "Z" : rawAxis === "HORIZONTAL" ? "X" : rawAxis;
  if (axis === "X") s = s.rotate(90, [0, 0, 0], [0, 1, 0]);
  else if (axis === "Y") s = s.rotate(-90, [0, 0, 0], [1, 0, 0]);
  else if (axis !== "Z") throw new Error(`unsupported cylinder axis "${p.axis}"`);
  const x = num(p.x);
  const y = num(p.y);
  const z = num(p.z);
  // Cylinder now spans [0,h] along its axis from the origin; shift by
  // -h/2 along the axis so (x,y,z) lands on the centre.
  if (axis === "X") s = s.translate(x - h / 2, y, z);
  else if (axis === "Y") s = s.translate(x, y - h / 2, z);
  else s = s.translate(x, y, z - h / 2);
  return s;
}

function buildSphere(p, ns) {
  const r = num(p.radius, num(p.diameter) / 2);
  if (r <= 0) throw new Error("sphere requires positive diameter");
  let s = ns.makeSphere(r);
  const x = num(p.x);
  const y = num(p.y);
  const z = num(p.z);
  if (x || y || z) s = s.translate(x, y, z);
  return s;
}

function planeFallbackTranslate(plane, x, y) {
  // Sketch axes -> global axes: XY:(X,Y) XZ:(X,Z) YZ:(Y,Z).
  if (plane === "XZ") return [x, 0, y];
  if (plane === "YZ") return [0, x, y];
  return [x, y, 0];
}

function buildSketchExtrude(p, ns) {
  const plane = String(p.plane ?? "XY").toUpperCase();
  if (!["XY", "XZ", "YZ"].includes(plane)) {
    throw new Error(`unsupported sketch plane "${p.plane}" (expected XY/XZ/YZ)`);
  }
  const profile = String(p.profile ?? "rectangle").toLowerCase();
  const depth = Math.abs(num(p.depth));
  if (depth <= 0) throw new Error("sketchExtrude requires depth > 0");

  let drawing;
  if (profile === "circle") {
    const r = num(p.radius, num(p.outerRadius, num(p.diameter) / 2));
    if (r <= 0) throw new Error("circle profile requires positive radius");
    drawing = ns.drawCircle(r);
  } else if (profile === "polygon") {
    if (Array.isArray(p.points) && p.points.length >= 3) {
      const raw = p.points.map((pt) =>
        Array.isArray(pt) ? [num(pt[0]), num(pt[1])] : [num(pt && pt.x), num(pt && pt.y)]
      );
      // Drop consecutive duplicates and a repeated closing point: close()
      // already adds the segment back to the first point.
      const pts = [];
      for (const pt of raw) {
        const prev = pts[pts.length - 1];
        if (!prev || Math.abs(prev[0] - pt[0]) > 1e-9 || Math.abs(prev[1] - pt[1]) > 1e-9) {
          pts.push(pt);
        }
      }
      if (
        pts.length > 1 &&
        Math.abs(pts[0][0] - pts[pts.length - 1][0]) <= 1e-9 &&
        Math.abs(pts[0][1] - pts[pts.length - 1][1]) <= 1e-9
      ) {
        pts.pop();
      }
      if (pts.length < 3) throw new Error("polygon profile needs at least 3 distinct points");
      const pen = ns.draw(pts[0]);
      for (let i = 1; i < pts.length; i += 1) pen.lineTo(pts[i]);
      drawing = pen.close();
    } else {
      const r = num(p.outerRadius, num(p.radius, 10));
      const sides = Math.max(3, Math.round(num(p.sides, 6)));
      if (r <= 0) throw new Error("polygon profile requires positive outerRadius");
      drawing = ns.drawPolysides(r, sides);
    }
  } else if (profile === "rectangle") {
    const len = num(p.length);
    const wid = num(p.width);
    if (len <= 0 || wid <= 0) {
      throw new Error("rectangle profile requires positive length/width");
    }
    const cr = num(p.cornerR);
    drawing = cr > 0
      ? ns.drawRoundedRectangle(len, wid, cr)
      : ns.drawRoundedRectangle(len, wid);
  } else {
    throw new Error(`unsupported sketch profile "${p.profile}"`);
  }

  const cx = num(p.x);
  const cy = num(p.y);
  let pending = null;
  if (cx || cy) {
    try {
      drawing = drawing.translate(cx, cy);
    } catch {
      pending = planeFallbackTranslate(plane, cx, cy);
    }
  }

  // offset shifts the sketch plane along its normal (numeric origin).
  const offset = p.offset === undefined || p.offset === null ? 0 : num(p.offset);
  const sketch = drawing.sketchOnPlane(plane, offset);

  // Read the sketch normal before extrude() consumes the sketch.
  let dir = [...(PLANE_NORMALS[plane] || [0, 0, 1])];
  try {
    const dd = sketch && sketch.defaultDirection;
    if (dd) {
      const t = typeof dd.toTuple === "function"
        ? dd.toTuple()
        : Array.isArray(dd)
          ? dd
          : [dd.x, dd.y, dd.z];
      const cand = normalizeVec([num(t[0]), num(t[1]), num(t[2])]);
      if (cand.some((v) => v !== 0)) dir = cand;
    }
  } catch {
    // keep the plane-normal fallback
  }

  const direction = String(p.direction ?? "positive").toLowerCase();
  let shape;
  if (direction === "negative") {
    shape = sketch.extrude(depth, { extrusionDirection: dir.map((v) => -v) });
  } else if (direction === "symmetric") {
    shape = sketch.extrude(depth / 2);
    shape = shape.translate(
      -dir[0] * (depth / 2),
      -dir[1] * (depth / 2),
      -dir[2] * (depth / 2)
    );
  } else if (direction === "positive") {
    shape = sketch.extrude(depth);
  } else {
    throw new Error(`unsupported extrude direction "${p.direction}"`);
  }
  if (pending) shape = shape.translate(pending[0], pending[1], pending[2]);
  return shape;
}

function buildRevolve(p, ns) {
  const outer = num(p.outerRadius, num(p.radius));
  const inner = num(p.innerRadius);
  const height = num(p.height);
  const angle = num(p.angle, 360);
  if (outer <= 0 || height <= 0) {
    throw new Error("revolve requires positive outerRadius/height");
  }
  if (angle >= 360) {
    // Full ring: outer cylinder cut by an oversized inner cylinder.
    const outerCyl = ns.makeCylinder(outer, height);
    if (inner <= 0) return outerCyl;
    if (inner >= outer) throw new Error("revolve innerRadius must be < outerRadius");
    const innerCyl = ns.makeCylinder(inner, height + 2, [0, 0, -1]);
    try {
      const ring = outerCyl.cut(innerCyl);
      safeDelete(innerCyl);
      safeDelete(outerCyl);
      return ring;
    } catch (e) {
      safeDelete(innerCyl);
      throw e;
    }
  }
  if (angle <= 0) throw new Error("revolve requires positive angle");
  if (inner > 0 && inner >= outer) {
    throw new Error("revolve innerRadius must be < outerRadius");
  }
  // Partial ring: rectangle on the XZ plane (sketch x = radius, sketch y = Z),
  // revolved about the global Z axis through the origin.
  let sketch;
  if (typeof ns.Sketcher === "function") {
    const sk = new ns.Sketcher("XZ");
    sk.movePointerTo([inner, 0])
      .lineTo([outer, 0])
      .lineTo([outer, height])
      .lineTo([inner, height]);
    sketch = sk.close();
  } else {
    const drawing = ns
      .drawRoundedRectangle(outer - inner, height)
      .translate((inner + outer) / 2, height / 2);
    sketch = drawing.sketchOnPlane("XZ", 0);
  }
  return sketch.revolve("Z", { angle });
}

function buildHole(p, ns, solid) {
  if (!solid) throw new Error("hole requires an existing solid");
  const d = num(p.diameter);
  if (d <= 0) throw new Error("hole requires positive diameter");
  const bb = plainBbox(solid);
  const top = bb.max[2];
  const bottom = bb.min[2];
  const margin = 1;
  const depth = num(p.depth);
  let toolBottom;
  let toolHeight;
  if (depth > 0) {
    toolBottom = top - depth;
    toolHeight = depth + margin;
  } else {
    // depth <= 0: through all, extended past both faces.
    toolBottom = bottom - margin;
    toolHeight = top - bottom + 2 * margin;
    if (toolHeight <= 0) toolHeight = 2 * margin;
  }
  const x = num(p.x);
  const y = num(p.y);
  let tool = ns.makeCylinder(d / 2, toolHeight, [x, y, toolBottom]);
  const cbD = num(p.counterboreDiameter);
  const cbDepth = num(p.counterboreDepth);
  if (cbD > 0 && cbDepth > 0) {
    const cb = ns.makeCylinder(cbD / 2, cbDepth + margin, [x, y, top - cbDepth]);
    try {
      const fused = tool.fuse(cb);
      safeDelete(cb);
      safeDelete(tool);
      tool = fused;
    } catch (e) {
      safeDelete(cb);
      throw e;
    }
  }
  return tool;
}

function buildEdgeOp(p, ns, solid, kind) {
  const isFillet = kind === "fillet";
  const radius = isFillet ? num(p.radius) : num(p.distance, num(p.radius));
  if (radius <= 0) {
    throw new Error(`${kind} requires positive ${isFillet ? "radius" : "distance"}`);
  }
  const scope = String(p.scope ?? "all").toLowerCase();
  if (scope === "vertical") {
    return solid[kind](radius, (f) => f.inDirection("Z"));
  }
  if (scope === "top") {
    return solid[kind](radius, (f, shape) => {
      try {
        if (ns && typeof ns.topMost === "function") {
          return f.when(ns.topMost(shape)).parallelTo("XY");
        }
      } catch {
        // fall through to the parallel-only filter
      }
      return f.parallelTo("XY");
    });
  }
  if (scope === "bottom") {
    return solid[kind](radius, (f, shape) => {
      try {
        if (ns && typeof ns.bottomMost === "function") {
          return f.when(ns.bottomMost(shape)).parallelTo("XY");
        }
      } catch {
        // fall through to the parallel-only filter
      }
      return f.parallelTo("XY");
    });
  }
  if (scope === "all" || scope === "") return solid[kind](radius);
  throw new Error(`unsupported ${kind} scope "${p.scope}"`);
}

function buildShell(p, ns, solid) {
  if (!solid) throw new Error("shell requires an existing solid");
  const thickness = num(p.thickness);
  if (thickness <= 0) throw new Error("shell requires positive thickness");
  const bb = plainBbox(solid);
  const open = String(p.openFace ?? "top").toLowerCase();
  let plane;
  let coord;
  if (open === "bottom") {
    plane = "XY";
    coord = [0, 0, bb.min[2]];
  } else if (open === "front") {
    plane = "XZ";
    coord = [0, bb.min[1], 0];
  } else if (open === "back") {
    plane = "XZ";
    coord = [0, bb.max[1], 0];
  } else if (open === "top") {
    plane = "XY";
    coord = [0, 0, bb.max[2]];
  } else {
    throw new Error(`unsupported shell openFace "${p.openFace}"`);
  }
  // Point origin (not a scalar): a scalar origin is placed along the plane
  // normal, and the XZ normal is -Y, which would flip the front plane.
  return solid.shell(thickness, (f) => f.inPlane(plane, coord));
}

// --- feature tree ------------------------------------------------------------

/**
 * Sequentially build a feature list into a single Shape3D.
 * The first solid feature seeds the result; later solid features are
 * fused/cut/intersected per params.operation. fillet/chamfer/shell
 * transform the current solid. Patterns duplicate the last standalone
 * (non-pattern, non-transform) feature shape.
 * The caller owns the returned shape and should delete() it when done.
 */
export function buildDesign(features, cad) {
  const ns = cadNamespace(cad);
  if (!Array.isArray(features)) {
    throw new Error("buildDesign: features must be an array");
  }
  let solid = null;
  let lastStandalone = null; // { shape, operation, cloned }

  const rememberStandalone = (tool, op) => {
    let clone = null;
    let cloned = false;
    try {
      if (tool && typeof tool.clone === "function") {
        clone = tool.clone();
        cloned = true;
      }
    } catch {
      clone = null;
      cloned = false;
    }
    if (lastStandalone) safeDelete(lastStandalone.shape);
    lastStandalone = { shape: cloned ? clone : tool, operation: op, cloned };
  };

  const applyTool = (tool, op) => {
    if (!solid) {
      if (op !== "add") {
        throw new Error(`"${op}" feature has no preceding solid to ${op} from`);
      }
      solid = tool;
      return;
    }
    const prev = solid;
    const next = applyBoolean(prev, tool, op);
    safeDelete(prev);
    // Only delete the tool wrapper when the standalone clone is separate.
    if (lastStandalone && lastStandalone.cloned) safeDelete(tool);
    solid = next;
  };

  const typeAliases = {
    sketchextrude: "sketchExtrude",
    patternlinear: "patternLinear",
    patterncircular: "patternCircular",
  };

  for (let i = 0; i < features.length; i += 1) {
    const feature = features[i];
    if (!feature || typeof feature !== "object") continue;
    const p = feature.params ?? {};
    if (feature.suppressed || p.suppressed) continue;
    const typeRaw = String(feature.type ?? "").trim();
    const type = typeAliases[typeRaw.toLowerCase()] ?? typeRaw;
    const label = feature.name || feature.id || `feature ${i + 1}`;
    try {
      if (type === "box") {
        const tool = buildBox(p, ns);
        const op = normalizeOp(p.operation ?? feature.operation, "add");
        rememberStandalone(tool, op);
        applyTool(tool, op);
      } else if (type === "cylinder") {
        const tool = buildCylinder(p, ns);
        const op = normalizeOp(p.operation ?? feature.operation, "add");
        rememberStandalone(tool, op);
        applyTool(tool, op);
      } else if (type === "sphere") {
        const tool = buildSphere(p, ns);
        const op = normalizeOp(p.operation ?? feature.operation, "add");
        rememberStandalone(tool, op);
        applyTool(tool, op);
      } else if (type === "sketchExtrude") {
        const tool = buildSketchExtrude(p, ns);
        const op = normalizeOp(p.operation ?? feature.operation, "add");
        rememberStandalone(tool, op);
        applyTool(tool, op);
      } else if (type === "revolve") {
        const tool = buildRevolve(p, ns);
        const op = normalizeOp(p.operation ?? feature.operation, "add");
        rememberStandalone(tool, op);
        applyTool(tool, op);
      } else if (type === "hole") {
        const tool = buildHole(p, ns, solid);
        const op = normalizeOp(p.operation ?? feature.operation, "cut");
        rememberStandalone(tool, op);
        applyTool(tool, op);
      } else if (type === "code") {
        const tool = buildCode(p.code ?? feature.code ?? "", ns);
        const op = normalizeOp(p.operation ?? feature.operation, "add");
        rememberStandalone(tool, op);
        applyTool(tool, op);
      } else if (type === "fillet" || type === "chamfer") {
        if (!solid) throw new Error(`${type} requires an existing solid`);
        const prev = solid;
        const next = buildEdgeOp(p, ns, prev, type);
        safeDelete(prev);
        solid = next;
      } else if (type === "shell") {
        if (!solid) throw new Error("shell requires an existing solid");
        const prev = solid;
        const next = buildShell(p, ns, prev);
        safeDelete(prev);
        solid = next;
      } else if (type === "patternLinear") {
        if (!solid) throw new Error("patternLinear requires an existing solid");
        if (!lastStandalone || !lastStandalone.shape) {
          throw new Error("patternLinear requires a previous non-pattern feature");
        }
        const count = Math.max(1, Math.round(num(p.count, 1)));
        const dx = num(p.dx);
        const dy = num(p.dy);
        const dz = num(p.dz);
        // i = 0 is the original feature; copies start at i = 1.
        for (let k = 1; k < count; k += 1) {
          let copy = lastStandalone.shape.clone();
          copy = copy.translate(dx * k, dy * k, dz * k);
          const prev = solid;
          const next = applyBoolean(prev, copy, lastStandalone.operation);
          safeDelete(prev);
          safeDelete(copy);
          solid = next;
        }
      } else if (type === "patternCircular") {
        if (!solid) throw new Error("patternCircular requires an existing solid");
        if (!lastStandalone || !lastStandalone.shape) {
          throw new Error("patternCircular requires a previous non-pattern feature");
        }
        const count = Math.max(1, Math.round(num(p.count, 1)));
        const total = num(p.totalAngle, 360);
        // Full circle: even spacing (no coincident copy at 360). Partial arc:
        // copies span the arc inclusively (first at 0, last at totalAngle).
        let step = 0;
        if (count > 1) {
          step = Math.abs(total) >= 360 ? total / count : total / (count - 1);
        }
        for (let k = 1; k < count; k += 1) {
          let copy = lastStandalone.shape.clone();
          copy = copy.rotate(step * k, [0, 0, 0], [0, 0, 1]);
          const prev = solid;
          const next = applyBoolean(prev, copy, lastStandalone.operation);
          safeDelete(prev);
          safeDelete(copy);
          solid = next;
        }
      } else {
        throw new Error(`unknown feature type "${typeRaw || "(missing)"}"`);
      }
    } catch (e) {
      safeDelete(solid);
      if (lastStandalone) safeDelete(lastStandalone.shape);
      solid = null;
      lastStandalone = null;
      throw new Error(
        `Feature "${label}" (${type || "unknown"}): ${e && e.message ? e.message : String(e)}`
      );
    }
  }

  if (lastStandalone) safeDelete(lastStandalone.shape);
  if (!solid) {
    throw new Error("buildDesign: no solid features (empty design or all suppressed)");
  }
  return solid;
}
