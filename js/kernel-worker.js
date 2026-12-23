// Replicad kernel Web Worker (module worker).
// Messages: { id, kind: 'init'|'build'|'export'|'code'|'project', ... }
// Replies:  { id, ok:true, ... } or { id, ok:false, error }
import initOC from "../vendor/replicad-opencascadejs/dist/replicad_single.js";
import * as cad from "../vendor/replicad/dist/replicad.js";
import { setOC } from "../vendor/replicad/dist/replicad.js";
import { buildDesign, buildCode, shapeToMesh, projectShape } from "./design-build.js";

let ocPromise = null;

// Lazy singleton init; a failed init clears the promise so the next
// message retries instead of replaying the cached rejection.
async function ensureOC() {
  if (!ocPromise) {
    ocPromise = (async () => {
      const oc = await initOC();
      setOC(oc);
      return oc;
    })();
  }
  try {
    return await ocPromise;
  } catch (e) {
    ocPromise = null;
    throw e;
  }
}

function safeDelete(shape) {
  try {
    if (shape && typeof shape.delete === "function") shape.delete();
  } catch {
    // best effort
  }
}

// Build, run fn(shape), then always delete the shape wrapper.
async function withBuiltShape(features, fn) {
  await ensureOC();
  const shape = buildDesign(features, cad);
  try {
    return await fn(shape);
  } finally {
    safeDelete(shape);
  }
}

// Convert plain mesh arrays to typed arrays and collect transferables.
// Indices use Uint32Array (three.js setIndex expects an integer type).
function meshForTransfer(shape) {
  const mesh = shapeToMesh(shape, cad);
  const vertices = new Float32Array(mesh.vertices);
  const normals = new Float32Array(mesh.normals);
  const triangles = new Uint32Array(mesh.triangles);
  const edgeLines = new Float32Array(mesh.edgeLines);
  return {
    mesh: {
      vertices,
      normals,
      triangles,
      edgeLines,
      bbox: mesh.bbox,
      volume: mesh.volume,
    },
    transfer: [vertices.buffer, normals.buffer, triangles.buffer, edgeLines.buffer],
  };
}

self.onmessage = async (event) => {
  const data = (event && event.data) || {};
  const id = data.id;
  try {
    if (data.kind === "init") {
      await ensureOC();
      self.postMessage({ id, ok: true });
    } else if (data.kind === "build") {
      const { mesh, transfer } = await withBuiltShape(data.features, (shape) =>
        meshForTransfer(shape)
      );
      self.postMessage({ id, ok: true, mesh }, transfer);
    } else if (data.kind === "code") {
      await ensureOC();
      const shape = buildCode(data.code ?? "", cad);
      try {
        const { mesh, transfer } = meshForTransfer(shape);
        self.postMessage({ id, ok: true, mesh }, transfer);
      } finally {
        safeDelete(shape);
      }
    } else if (data.kind === "export") {
      const format = String(data.format ?? "step").toLowerCase();
      if (format !== "step" && format !== "stl") {
        throw new Error(`export: unsupported format "${data.format}" (expected "step" or "stl")`);
      }
      const blob = await withBuiltShape(data.features, (shape) =>
        format === "step" ? shape.blobSTEP() : shape.blobSTL({ binary: true })
      );
      self.postMessage({ id, ok: true, format, blob });
    } else if (data.kind === "project") {
      const views = await withBuiltShape(data.features, (shape) =>
        projectShape(shape, cad).views
      );
      self.postMessage({ id, ok: true, views });
    } else {
      throw new Error(`Unknown message kind "${data.kind ?? ""}"`);
    }
  } catch (e) {
    self.postMessage({ id, ok: false, error: String((e && e.message) || e) });
  }
};
