// OpenCadX — workbench application (main thread).
// Three.js viewport + UI state. All CAD geometry is computed by the
// Replicad/OpenCascade kernel in js/kernel-worker.js.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import {
  parsePrompt, featuresToCode, PARAM_DEFS, EXAMPLE_PROMPTS,
  defaultFeatures, makeFeature, uid,
} from './prompt.js';
import {
  loadSettings, saveSettings, clearSettings, isConfigured, testConnection, generateCad, LLM_PRESETS,
} from './llm.js';
import {
  loadBackendSettings, saveBackendSettings, clearBackendSettings,
  backendHealth, backendBuild, backendExport, backendGenerate,
} from './backend.js';
import { featuresToPython } from './build123d.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const clone = (v) => JSON.parse(JSON.stringify(v));
const fmt = (n, d = 1) => (Number.isFinite(n) ? n.toFixed(d) : '–');

/* ---------------- state ---------------- */
const LS_KEY = 'opencadx.v1';
const ADD_MAP = { sketch: 'sketchExtrude' };
const state = {
  projectName: 'Untitled Part',
  branch: 'main',
  branches: {},            // name -> {features, savedAt}
  features: [],
  selectedId: null,
  material: { preset: 'aluminum', color: '#c8ccd2', metalness: 0.9, roughness: 0.35 },
};
let undoStack = [], redoStack = [];
let backendSettings = loadBackendSettings();
let currentPython = null;  // last Python code used in backend mode
function isBackendEngine() { return backendSettings && backendSettings.engine === 'backend'; }
function isPythonCode(code) {
  return typeof code === 'string' && (code.includes('bd.') || code.includes('import build123d'));
}
function currentDesignCodePython() {
  const active = state.features.filter((f) => !f.suppressed);
  if (active.length === 1 && active[0].type === 'code' && isPythonCode(active[0].params?.code)) {
    return active[0].params.code;
  }
  return featuresToPython(state.features);
}
function backendMeshToApp(mesh) {
  if (!mesh || typeof mesh !== 'object') return { vertices: [], triangles: [], bbox: null, volume: null };
  return {
    vertices: Array.isArray(mesh.vertices) ? mesh.vertices : [],
    triangles: Array.isArray(mesh.triangles) ? mesh.triangles : [],
    normals: Array.isArray(mesh.normals) ? mesh.normals : undefined,
    edgeLines: Array.isArray(mesh.edgeLines) ? mesh.edgeLines : [],
    bbox: mesh.bbox && Array.isArray(mesh.bbox.min) && Array.isArray(mesh.bbox.max) ? mesh.bbox : null,
    volume: typeof mesh.volume === 'number' ? mesh.volume : null,
  };
}
let currentBBox = null;    // kernel coords {min:[x,y,z], max:[x,y,z]}
let currentVolume = null;
let codeDirty = false;
let saveTimer = null;

function setStatus(msg, ms = 0) {
  const el = $('statusBar');
  if (el) el.textContent = msg;
  if (ms) setTimeout(() => { if (el && el.textContent === msg) el.textContent = 'Ready.'; }, ms);
}
function setKernelStatus(text, dataState) {
  const el = $('kernelStatus');
  if (!el) return;
  el.dataset.state = dataState;
  const dot = el.querySelector('.status-dot');
  el.textContent = '';
  if (dot) el.appendChild(dot);
  el.appendChild(document.createTextNode(text));
}
function setSaveState(text, dirty) {
  const el = $('saveState');
  if (!el) return;
  el.dataset.state = dirty ? 'dirty' : 'saved';
  el.classList.toggle('is-dirty', !!dirty);
  const dot = el.querySelector('.save-dot');
  el.textContent = '';
  if (dot) el.appendChild(dot);
  el.appendChild(document.createTextNode(text));
}

/* ---------------- persistence (localStorage) ---------------- */
function persist() {
  try {
    state.branches[state.branch] = { features: state.features, savedAt: Date.now() };
    localStorage.setItem(LS_KEY, JSON.stringify({
      projectName: state.projectName, branch: state.branch,
      branches: state.branches, material: state.material,
    }));
    setSaveState('Saved', false);
  } catch (e) { setSaveState('Save failed', true); }
}
function schedulePersist() {
  setSaveState('Unsaved', true);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(persist, 500);
}
function loadPersisted() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return false;
    const d = JSON.parse(raw);
    if (d.projectName) state.projectName = d.projectName;
    if (d.branches && typeof d.branches === 'object') state.branches = d.branches;
    if (d.branch && state.branches[d.branch]) state.branch = d.branch;
    if (d.material) state.material = { ...state.material, ...d.material };
    return true;
  } catch { return false; }
}
function refreshBranchSelect() {
  const sel = $('branchSelect');
  sel.innerHTML = '';
  for (const name of Object.keys(state.branches).sort()) {
    const o = document.createElement('option');
    o.value = name; o.textContent = name;
    if (name === state.branch) o.selected = true;
    sel.appendChild(o);
  }
  if (!Object.keys(state.branches).length) {
    const o = document.createElement('option');
    o.value = state.branch; o.textContent = state.branch;
    sel.appendChild(o);
  }
}

/* ---------------- kernel worker client ---------------- */
const worker = new Worker(new URL('./kernel-worker.js', import.meta.url), { type: 'module' });
const pending = new Map();
let msgSeq = 0;
worker.onmessage = (e) => {
  const { id, ok, error } = e.data || {};
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  if (ok) p.resolve(e.data); else p.reject(new Error(error || 'Kernel error'));
};
worker.onerror = (e) => {
  setKernelStatus('Kernel error — click to retry', 'error');
  setStatus(`Kernel worker error: ${e.message || 'failed to load'}`);
  for (const [, p] of pending) p.reject(new Error(e.message || 'worker error'));
  pending.clear();
};
function kernelCall(kind, payload = {}, timeoutMs = 180000) {
  const id = ++msgSeq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    if (timeoutMs) setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error(`Kernel ${kind} timed out`)); }
    }, timeoutMs);
    worker.postMessage({ id, kind, ...payload });
  });
}
async function ensureKernel() {
  setKernelStatus('Kernel loading…', 'loading');
  try {
    await kernelCall('init', {}, 300000);
    setKernelStatus('Kernel ready', 'ready');
    return true;
  } catch (e) {
    setKernelStatus('Kernel failed — click to retry', 'error');
    setStatus(`Kernel failed to start: ${e.message}. Serving over http(s) (not file://) is required for WASM.`);
    return false;
  }
}
async function retryKernel() {
  if (isBackendEngine()) {
    try { await backendHealth(backendSettings.backendUrl); } catch { /* failure surfaces on rebuild */ }
    setKernelStatus('Backend mode', 'ready');
    await rebuild();
    return;
  }
  const ok = await ensureKernel();
  if (ok) await rebuild('kernel retry');
}
$('kernelStatus')?.addEventListener('click', () => { retryKernel(); });

/* ---------------- three.js viewport ---------------- */
const viewportEl = $('viewport');
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.localClippingEnabled = true;
viewportEl.prepend(renderer.domElement);
renderer.domElement.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;';

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0e0f12);
const camera = new THREE.PerspectiveCamera(42, 1, 0.5, 20000);
camera.position.set(140, 110, 140);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;

try {
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
} catch { /* environment is decorative */ }

const hemi = new THREE.HemisphereLight(0xe6e7ea, 0x1a1b1f, 0.55);
scene.add(hemi);
const key = new THREE.DirectionalLight(0xffffff, 1.6);
key.position.set(120, 180, 90);
scene.add(key);
const rim = new THREE.DirectionalLight(0x9a9daa, 0.5);
rim.position.set(-140, 60, -120);
scene.add(rim);

const grid = new THREE.GridHelper(400, 40, 0x2a2d36, 0x1a1b1f);
grid.material.transparent = true;
grid.material.opacity = 0.55;
scene.add(grid);

// Kernel is Z-up; rotate the model group Z-up -> Three.js Y-up: (x,y,z)k -> (x,z,-y)t
const modelGroup = new THREE.Group();
modelGroup.rotation.x = -Math.PI / 2;
scene.add(modelGroup);

const solidMaterial = new THREE.MeshStandardMaterial({
  color: 0xc8ccd2, metalness: 0.9, roughness: 0.35,
  clippingPlanes: null, side: THREE.DoubleSide,
});
const edgeMaterial = new THREE.LineBasicMaterial({ color: 0x8a8f9a, transparent: true, opacity: 0.5 });
let solidMesh = null, edgeLines = null;

function resize() {
  const w = viewportEl.clientWidth || 1, h = viewportEl.clientHeight || 1;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(viewportEl);
resize();
(function animate() {
  requestAnimationFrame(animate);
  controls.update();
  renderer.render(scene, camera);
})();
// Debug/inspection handle (also handy in devtools console).
window.__opencadx = { scene, camera, renderer, controls, modelGroup, grid, state, THREE };

function kernelToThree(p) { return new THREE.Vector3(p[0], p[2], -p[1]); }
function fitCamera(bbox) {
  if (!bbox) return;
  const c = kernelToThree([(bbox.min[0] + bbox.max[0]) / 2, (bbox.min[1] + bbox.max[1]) / 2, (bbox.min[2] + bbox.max[2]) / 2]);
  const size = Math.max(bbox.max[0] - bbox.min[0], bbox.max[1] - bbox.min[1], bbox.max[2] - bbox.min[2], 10);
  const dist = size * 1.9;
  setView('iso', c, dist);
  controls.target.copy(c);
}
function setView(name, centre, dist) {
  const c = centre || controls.target.clone();
  const d = dist || camera.position.distanceTo(c) || 200;
  const dirs = {
    iso: new THREE.Vector3(1, 1, 1),
    top: new THREE.Vector3(0.02, 1, 0.02),
    front: new THREE.Vector3(0, 0, 1),
    right: new THREE.Vector3(1, 0, 0),
  };
  const dir = (dirs[name] || dirs.iso).clone().normalize();
  camera.position.copy(c).addScaledVector(dir, d);
  camera.lookAt(c);
  controls.target.copy(c);
  controls.update();
}
document.querySelectorAll('#viewBar [data-view]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#viewBar [data-view]').forEach((b) => {
      const on = b === btn;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', String(on));
    });
    setView(btn.dataset.view);
  });
});
$('gridToggle')?.addEventListener('change', (e) => { grid.visible = e.target.checked; });
$('edgesToggle')?.addEventListener('change', (e) => { if (edgeLines) edgeLines.visible = e.target.checked; });

/* section cut */
function applySection() {
  const plane = $('sectionPlane')?.value || 'none';
  const v = Number($('sectionRange')?.value ?? 50) / 100;
  const label = $('sectionValue');
  if (label) label.textContent = `${Math.round(v * 100)}%`;
  if (plane === 'none' || !currentBBox) { solidMaterial.clippingPlanes = null; return; }
  const ax = plane === 'XY' ? 2 : plane === 'XZ' ? 1 : 0;
  const t = currentBBox.min[ax] + (currentBBox.max[ax] - currentBBox.min[ax]) * v;
  let pl;
  if (plane === 'XY') pl = new THREE.Plane(new THREE.Vector3(0, -1, 0), t);
  else if (plane === 'XZ') pl = new THREE.Plane(new THREE.Vector3(0, 0, 1), t);
  else pl = new THREE.Plane(new THREE.Vector3(-1, 0, 0), t);
  solidMaterial.clippingPlanes = [pl];
  if (edgeLines) edgeLines.material.clippingPlanes = [pl];
}
$('sectionPlane')?.addEventListener('change', applySection);
$('sectionRange')?.addEventListener('input', applySection);

/* ---------------- feature tree UI ---------------- */
const svgIcon = (inner) => `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${inner}</svg>`;
const TYPE_ICONS = {
  box: svgIcon('<path d="M21 8 12 3 3 8v8l9 5 9-5Z"/><path d="m3 8 9 5 9-5"/><path d="M12 13v8"/>'),
  cylinder: svgIcon('<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>'),
  sphere: svgIcon('<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><ellipse cx="12" cy="12" rx="4" ry="9"/>'),
  sketchExtrude: svgIcon('<path d="m14.5 4.5 5 5L8 21H3v-5Z"/><path d="m12 7 5 5"/>'),
  hole: svgIcon('<circle cx="12" cy="12" r="8"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/><circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none"/>'),
  fillet: svgIcon('<path d="M20 4H8a4 4 0 0 0-4 4v12"/><path d="M20 12H12a4 4 0 0 0-4 4v4"/>'),
  chamfer: svgIcon('<path d="M4 20V4h7l9 9v7Z"/><path d="m11 4 9 9"/>'),
  shell: svgIcon('<path d="M4 9v11h16V9"/><path d="M8 9v7h8V9"/>'),
  revolve: svgIcon('<path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 3v5h-5"/>'),
  patternLinear: svgIcon('<g fill="currentColor" stroke="none"><circle cx="5" cy="5" r="1.6"/><circle cx="12" cy="5" r="1.6"/><circle cx="19" cy="5" r="1.6"/><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/><circle cx="5" cy="19" r="1.6"/><circle cx="12" cy="19" r="1.6"/><circle cx="19" cy="19" r="1.6"/></g>'),
  patternCircular: svgIcon('<g fill="currentColor" stroke="none"><circle cx="12" cy="5" r="1.5"/><circle cx="16.9" cy="7.1" r="1.5"/><circle cx="19" cy="12" r="1.5"/><circle cx="16.9" cy="16.9" r="1.5"/><circle cx="12" cy="19" r="1.5"/><circle cx="7.1" cy="16.9" r="1.5"/><circle cx="5" cy="12" r="1.5"/><circle cx="7.1" cy="7.1" r="1.5"/></g>'),
  code: '&lt;/&gt;',
};
const ICON_EYE = svgIcon('<path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>');
const ICON_EYE_OFF = svgIcon('<path d="M9.9 5.9A9.4 9.4 0 0 1 12 5.5c6.5 0 10 6.5 10 6.5a17.6 17.6 0 0 1-2.2 3"/><path d="M6.6 6.9A13.8 13.8 0 0 0 2 12s3.5 6.5 10 6.5c1.2 0 2.3-.2 3.3-.6"/><path d="m3 3 18 18"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>');
const ICON_CHEVRON_UP = svgIcon('<path d="m5 15 7-7 7 7"/>');
const ICON_CHEVRON_DOWN = svgIcon('<path d="m5 9 7 7 7-7"/>');
const ICON_X = svgIcon('<path d="M5 5l14 14"/><path d="M19 5 5 19"/>');
function selectedFeature() { return state.features.find((f) => f.id === state.selectedId) || null; }

function renderTree() {
  const ol = $('featureTree');
  if (!state.features.length) {
    ol.innerHTML = '<li class="tree-empty">No features yet — add one above or build from a prompt.</li>';
    renderParams();
    return;
  }
  ol.innerHTML = state.features.map((f, i) => {
    const sel = f.id === state.selectedId;
    return `<li class="tree-row${sel ? ' selected' : ''}${f.suppressed ? ' suppressed' : ''}" draggable="true" data-id="${esc(f.id)}" aria-selected="${sel}">
      <button type="button" class="tree-select tree-main" data-action="select" data-id="${esc(f.id)}" title="Edit feature">
        <span class="tree-icon" aria-hidden="true">${TYPE_ICONS[f.type] || TYPE_ICONS.box}</span>
        <span class="tree-label">${esc(f.name || f.type)}${f.suppressed ? ' (suppressed)' : ''}</span>
      </button>
      <span class="tree-actions">
        <button type="button" class="tree-action" data-action="up" data-id="${esc(f.id)}" aria-label="Move up" ${i === 0 ? 'disabled' : ''}>${ICON_CHEVRON_UP}</button>
        <button type="button" class="tree-action" data-action="down" data-id="${esc(f.id)}" aria-label="Move down" ${i === state.features.length - 1 ? 'disabled' : ''}>${ICON_CHEVRON_DOWN}</button>
        <button type="button" class="tree-action" data-action="suppress" data-id="${esc(f.id)}" aria-label="Suppress or show" aria-pressed="${!!f.suppressed}">${f.suppressed ? ICON_EYE_OFF : ICON_EYE}</button>
        <button type="button" class="tree-action danger" data-action="delete" data-id="${esc(f.id)}" aria-label="Delete feature">${ICON_X}</button>
      </span>
    </li>`;
  }).join('');
  renderParams();
}

const ENUM_PARAMS = {
  operation: ['add', 'cut', 'intersect'],
  direction: ['positive', 'negative', 'symmetric'],
  axis: ['vertical', 'horizontal', 'Z', 'X', 'Y'],
  plane: ['XY', 'XZ', 'YZ'],
  profile: ['rectangle', 'circle', 'polygon'],
  scope: ['all', 'vertical', 'top'],
  openFace: ['top', 'bottom', 'front'],
};
function paramDefsFor(f) {
  const defs = (PARAM_DEFS && PARAM_DEFS[f.type]) || [];
  const have = new Set(defs.map((d) => d.key));
  const extra = [];
  for (const [k, v] of Object.entries(f.params || {})) {
    if (typeof v === 'number' && !have.has(k)) {
      extra.push({ key: k, label: k.replace(/([A-Z])/g, ' $1'), min: 0, max: Math.max(100, v * 2), step: 0.5 });
    }
  }
  for (const k of Object.keys(ENUM_PARAMS)) {
    if (f.params?.[k] !== undefined && !have.has(k)) {
      extra.push({ key: k, label: k.replace(/([A-Z])/g, ' $1') });
    }
  }
  return [...defs, ...extra];
}
function renderParams() {
  const panel = $('paramsPanel');
  const f = selectedFeature();
  if (!f) {
    const dims = currentBBox
      ? `${fmt(currentBBox.max[0] - currentBBox.min[0])} × ${fmt(currentBBox.max[1] - currentBBox.min[1])} × ${fmt(currentBBox.max[2] - currentBBox.min[2])} mm`
      : '—';
    const vol = currentVolume != null && Number.isFinite(currentVolume) ? `${fmt(currentVolume / 1000, 2)} cm³` : '—';
    const engineLabel = isBackendEngine() ? 'Backend (build123d)' : 'Browser (OpenCascade WASM)';
    panel.innerHTML = `<div class="design-summary">
      <p class="design-summary-title">Design summary</p>
      <dl class="summary-list">
        <div class="summary-row"><dt>Features</dt><dd>${state.features.length}</dd></div>
        <div class="summary-row"><dt>Overall size</dt><dd>${dims}</dd></div>
        <div class="summary-row"><dt>Volume</dt><dd>${vol}</dd></div>
        <div class="summary-row"><dt>CAD kernel</dt><dd>${engineLabel}</dd></div>
      </dl>
      <ul class="summary-tips">
        <li>Select a feature in the tree to edit its parameters here.</li>
        <li>Drag a slider to resize it — or drag tree rows to reorder them.</li>
        <li>Press Ctrl+Enter in the prompt box to build quickly.</li>
      </ul>
    </div>`;
    updateCodeView();
    return;
  }
  const defs = paramDefsFor(f);
  let html = `<div class="field"><label class="field-label" for="featureName">Name</label>
    <input id="featureName" class="select select-block" type="text" value="${esc(f.name || '')}"></div>`;
  if (f.type === 'code') {
    html += '<p class="hint">This feature is generated code. Edit it in the Code panel (below right) and press “Run code”.</p>';
  }
  for (const d of defs) {
    const key = d.key;
    const val = f.params?.[key];
    const label = esc(d.label || key);
    if (ENUM_PARAMS[key]) {
      const opts = ENUM_PARAMS[key].map((o) => `<option value="${o}"${o === val ? ' selected' : ''}>${o}</option>`).join('');
      html += `<div class="field"><label class="field-label" for="param-${esc(key)}">${label}</label>
        <select id="param-${esc(key)}" class="select select-block" data-param="${esc(key)}">${opts}</select></div>`;
    } else {
      const num = typeof val === 'number' ? val : 0;
      const min = d.min ?? 0, max = d.max ?? 500, step = d.step ?? 0.5;
      html += `<div class="field param-row">
        <div class="field-head"><label class="field-label" for="param-${esc(key)}">${label}</label>
        <span class="value-label mono" id="param-${esc(key)}-value">${fmt(num, d.integer ? 0 : 1)}${d.unit ? ' ' + esc(d.unit) : ''}</span></div>
        <input id="param-${esc(key)}" class="range-input" type="range" data-param="${esc(key)}"
          min="${min}" max="${max}" step="${step}" value="${num}" aria-label="${label}">
        <input class="select select-block" type="number" data-param-number="${esc(key)}"
          min="${min}" max="${max}" step="${step}" value="${num}" aria-label="${label} (number)">
      </div>`;
    }
  }
  if (Array.isArray(f.params?.points)) {
    html += `<p class="hint">Profile points: ${f.params.points.length} pts (generated profile — edit via prompt or code).</p>`;
  }
  panel.innerHTML = html;

  $('featureName')?.addEventListener('change', (e) => {
    pushUndo();
    f.name = e.target.value;
    renderTree(); schedulePersist();
  });
  panel.querySelectorAll('[data-param]').forEach((input) => {
    const key = input.dataset.param;
    const apply = (raw) => {
      const def = defs.find((d) => d.key === key);
      const v = ENUM_PARAMS[key] ? raw : (def?.integer ? Math.round(Number(raw)) : Number(raw));
      if (!ENUM_PARAMS[key] && !Number.isFinite(v)) return;
      f.params[key] = v;
      const lab = $(`param-${key}-value`);
      if (lab) lab.textContent = `${fmt(v, def?.integer ? 0 : 1)}${def?.unit ? ' ' + def.unit : ''}`;
      const numInput = panel.querySelector(`[data-param-number="${key}"]`);
      if (numInput && document.activeElement !== numInput) numInput.value = v;
      if (input.type === 'range' && document.activeElement !== input) input.value = v;
      scheduleRebuild();
      updateCodeView(true);
      schedulePersist();
    };
    input.addEventListener('input', apply);
    input.addEventListener('change', () => { pushUndoSoon(); });
  });
  panel.querySelectorAll('[data-param-number]').forEach((input) => {
    const key = input.dataset.paramNumber;
    input.addEventListener('input', () => {
      const def = defs.find((d) => d.key === key);
      const v = def?.integer ? Math.round(Number(input.value)) : Number(input.value);
      if (!Number.isFinite(v)) return;
      f.params[key] = v;
      const range = panel.querySelector(`[data-param="${key}"]`);
      if (range) range.value = clamp(v, Number(range.min), Number(range.max));
      const lab = $(`param-${key}-value`);
      if (lab) lab.textContent = `${fmt(v, def?.integer ? 0 : 1)}${def?.unit ? ' ' + def.unit : ''}`;
      scheduleRebuild(); updateCodeView(true); schedulePersist();
    });
    input.addEventListener('change', () => pushUndoSoon());
  });
  updateCodeView();
}

/* undo/redo — snapshot pushed on commit (change event), coalesced for slider drags */
let undoTimer = null;
function snapshot() { return JSON.stringify(state.features); }
function pushUndoSoon() {
  clearTimeout(undoTimer);
  undoTimer = setTimeout(() => {
    if (undoStack[undoStack.length - 1] !== snapshot()) {
      undoStack.push(snapshot()); if (undoStack.length > 60) undoStack.shift();
    }
    redoStack = []; refreshUndoButtons();
  }, 60);
}
function pushUndo() {
  undoStack.push(snapshot()); if (undoStack.length > 60) undoStack.shift();
  redoStack = []; refreshUndoButtons();
}
function refreshUndoButtons() {
  const u = $('undoBtn'), r = $('redoBtn');
  if (u) u.disabled = !undoStack.length;
  if (r) r.disabled = !redoStack.length;
}
function doUndo() {
  if (!undoStack.length) return;
  redoStack.push(snapshot());
  state.features = JSON.parse(undoStack.pop());
  if (!state.features.some((f) => f.id === state.selectedId)) state.selectedId = state.features[0]?.id || null;
  refreshUndoButtons(); renderTree(); scheduleRebuild(true); schedulePersist();
}
function doRedo() {
  if (!redoStack.length) return;
  undoStack.push(snapshot());
  state.features = JSON.parse(redoStack.pop());
  refreshUndoButtons(); renderTree(); scheduleRebuild(true); schedulePersist();
}
$('undoBtn')?.addEventListener('click', doUndo);
$('redoBtn')?.addEventListener('click', doRedo);

/* feature tree actions (delegation) */
$('featureTree')?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn || btn.disabled) return;
  const { action, id } = btn.dataset;
  const idx = state.features.findIndex((f) => f.id === id);
  if (idx < 0) return;
  pushUndo();
  if (action === 'select') { state.selectedId = id; renderTree(); return; }
  if (action === 'delete') {
    state.features.splice(idx, 1);
    if (state.selectedId === id) state.selectedId = state.features[Math.min(idx, state.features.length - 1)]?.id || null;
  } else if (action === 'suppress') {
    state.features[idx].suppressed = !state.features[idx].suppressed;
  } else if (action === 'up' && idx > 0) {
    [state.features[idx - 1], state.features[idx]] = [state.features[idx], state.features[idx - 1]];
  } else if (action === 'down' && idx < state.features.length - 1) {
    [state.features[idx + 1], state.features[idx]] = [state.features[idx], state.features[idx + 1]];
  } else { undoStack.pop(); refreshUndoButtons(); return; }
  renderTree(); scheduleRebuild(true); schedulePersist();
});

/* feature tree drag-to-reorder (delegation) */
let dragId = null;
let dragOverRow = null;
let dragBefore = true;
let dragFromAction = false;
function clearDragOver() {
  document.querySelectorAll('#featureTree .tree-row.drag-over-top, #featureTree .tree-row.drag-over-bottom')
    .forEach((el) => el.classList.remove('drag-over-top', 'drag-over-bottom'));
  dragOverRow = null;
}
function clearDragState() {
  clearDragOver();
  document.querySelectorAll('#featureTree .tree-row.dragging').forEach((el) => el.classList.remove('dragging'));
  dragId = null;
  dragFromAction = false;
}
const featureTreeEl = $('featureTree');
featureTreeEl?.addEventListener('mousedown', (e) => {
  dragFromAction = !!e.target.closest?.('button.tree-action');
});
featureTreeEl?.addEventListener('dragstart', (e) => {
  if (e.target.closest?.('button.tree-action') || dragFromAction) {
    e.preventDefault();
    dragFromAction = false;
    return;
  }
  const row = e.target.closest?.('.tree-row');
  if (!row || !row.dataset.id) return;
  dragId = row.dataset.id;
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', dragId); } catch { /* ignore */ }
  }
  row.classList.add('dragging');
});
featureTreeEl?.addEventListener('dragover', (e) => {
  const row = e.target.closest?.('.tree-row');
  if (!row || !dragId) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  if (row.dataset.id === dragId) { clearDragOver(); return; }
  const rect = row.getBoundingClientRect();
  const before = e.clientY < rect.top + rect.height / 2;
  document.querySelectorAll('#featureTree .tree-row.drag-over-top, #featureTree .tree-row.drag-over-bottom')
    .forEach((el) => { if (el !== row) el.classList.remove('drag-over-top', 'drag-over-bottom'); });
  row.classList.toggle('drag-over-top', before);
  row.classList.toggle('drag-over-bottom', !before);
  dragOverRow = row;
  dragBefore = before;
});
featureTreeEl?.addEventListener('dragleave', (e) => {
  const row = e.target.closest?.('.tree-row');
  if (!row) return;
  if (e.relatedTarget && row.contains(e.relatedTarget)) return;
  row.classList.remove('drag-over-top', 'drag-over-bottom');
  if (dragOverRow === row) dragOverRow = null;
});
featureTreeEl?.addEventListener('drop', (e) => {
  const row = e.target.closest?.('.tree-row');
  if (!row || !dragId) { clearDragState(); return; }
  e.preventDefault();
  const targetId = row.dataset.id;
  const rect = row.getBoundingClientRect();
  const before = dragOverRow === row ? dragBefore : e.clientY < rect.top + rect.height / 2;
  const fromIndex = state.features.findIndex((f) => f.id === dragId);
  const toIndex = state.features.findIndex((f) => f.id === targetId);
  if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) { clearDragState(); return; }
  if ((before && toIndex === fromIndex + 1) || (!before && toIndex === fromIndex - 1)) { clearDragState(); return; }
  pushUndo();
  const [moved] = state.features.splice(fromIndex, 1);
  let insertAt = state.features.findIndex((f) => f.id === targetId);
  if (!before) insertAt += 1;
  state.features.splice(insertAt, 0, moved);
  clearDragState();
  renderTree(); scheduleRebuild(true); schedulePersist();
});
featureTreeEl?.addEventListener('dragend', () => { clearDragState(); });

/* add-feature toolbar */
document.querySelectorAll('[data-add]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const raw = btn.dataset.add;
    const type = ADD_MAP[raw] || raw;
    pushUndo();
    let f;
    try { f = makeFeature(type); } catch { f = { id: uid(), name: type, type, suppressed: false, params: {} }; }
    state.features.push(f);
    state.selectedId = f.id;
    renderTree(); scheduleRebuild(true); schedulePersist();
    setStatus(`Added ${f.name || type}. Edit its parameters on the right.`);
  });
});

/* ---------------- code panel ---------------- */
function updateCodeView(force = false) {
  const ta = $('codeView');
  if (!ta || (codeDirty && !force)) return;
  const f = selectedFeature();
  if (isBackendEngine()) {
    ta.value = f?.type === 'code' && isPythonCode(f.params?.code)
      ? f.params.code
      : featuresToPython(state.features);
    currentPython = ta.value;
  } else {
    ta.value = f?.type === 'code' && typeof f.params?.code === 'string'
      ? f.params.code
      : featuresToCode(state.features);
  }
  codeDirty = false;
}
$('codeView')?.addEventListener('input', () => { codeDirty = true; });
function applyCodeDesign(code) {
  pushUndo();
  const f = selectedFeature();
  if (f?.type === 'code') {
    f.params.code = code;
  } else {
    const nf = { id: uid(), name: 'Code design', type: 'code', suppressed: false, params: { code, operation: 'add' } };
    if (typeof makeFeature === 'function') { try { Object.assign(nf, makeFeature('code', { code, operation: 'add' })); nf.id = uid(); } catch { /* keep nf */ } }
    state.features = [nf];
    state.selectedId = nf.id;
  }
  codeDirty = false;
  renderTree(); scheduleRebuild(true); schedulePersist();
}
function makePythonCodeFeature(code, name = 'Backend design') {
  let nf = null;
  try { nf = makeFeature('code', { code, operation: 'add' }, name); } catch { nf = null; }
  if (!nf) nf = { id: uid(), name, type: 'code', suppressed: false, params: {} };
  nf.type = 'code';
  nf.name = name;
  nf.params = { ...(nf.params || {}), code, operation: 'add', lang: 'python' };
  return nf;
}
function applyCodeDesignPython(code, mesh = null, name = 'Backend design') {
  pushUndo();
  const nf = makePythonCodeFeature(code, name);
  state.features = [nf];
  state.selectedId = nf.id;
  currentPython = code;
  codeDirty = false;
  buildSeq += 1; // invalidate any in-flight rebuild; mesh below is authoritative
  renderTree(); updateCodeView(true);
  if (mesh) applyMesh(backendMeshToApp(mesh));
  else scheduleRebuild(true);
  schedulePersist();
}
$('runCodeBtn')?.addEventListener('click', async () => {
  const code = $('codeView').value.trim();
  if (!code) { setStatus('Code panel is empty.'); return; }
  const wasCodeFeature = selectedFeature()?.type === 'code';
  if (isBackendEngine()) {
    const f = selectedFeature();
    if (f?.type === 'code') {
      pushUndo();
      f.params.code = code;
      f.params.lang = 'python';
      f.params.operation = f.params.operation || 'add';
      currentPython = code;
      codeDirty = false;
      renderTree(); scheduleRebuild(true); schedulePersist();
    } else {
      applyCodeDesignPython(code, null, 'Code design');
    }
    setStatus(wasCodeFeature ? 'Code feature updated.' : 'Design replaced by code feature (undo to restore the feature tree).');
    return;
  }
  applyCodeDesign(code);
  setStatus(wasCodeFeature ? 'Code feature updated.' : 'Design replaced by code feature (undo to restore the feature tree).');
});
$('copyCodeBtn')?.addEventListener('click', async () => {
  const ta = $('codeView');
  if (!ta) return;
  try {
    await navigator.clipboard.writeText(ta.value);
    setStatus('Code copied.');
  } catch {
    ta.focus();
    ta.select();
    try {
      document.execCommand('copy');
      setStatus('Code copied.');
    } catch { setStatus('Copy failed — select the code and copy manually.'); }
  }
});

/* ---------------- rebuild pipeline ---------------- */
let buildSeq = 0, rebuildTimer = null;
function scheduleRebuild(now = false) {
  clearTimeout(rebuildTimer);
  rebuildTimer = setTimeout(() => rebuild(), now ? 0 : 220);
}
async function rebuild() {
  const seq = ++buildSeq;
  setKernelStatus('Building…', 'loading');
  if (isBackendEngine()) {
    try {
      const code = currentDesignCodePython();
      currentPython = code;
      const mesh = await backendBuild({ code, backendUrl: backendSettings.backendUrl });
      if (seq !== buildSeq) return;
      applyMesh(backendMeshToApp(mesh));
      setKernelStatus('Backend ready', 'ready');
    } catch (e) {
      if (seq !== buildSeq) return;
      setKernelStatus('Backend error', 'error');
      setStatus(`Backend build failed: ${e.message} (is backend/server.py running?)`);
    }
    return;
  }
  try {
    const res = await kernelCall('build', { features: clone(state.features) });
    if (seq !== buildSeq) return;
    applyMesh(res.mesh);
    setKernelStatus('Kernel ready', 'ready');
  } catch (e) {
    if (seq !== buildSeq) return;
    setKernelStatus('Build error', 'error');
    setStatus(`Build failed: ${e.message}`);
  }
}
function applyMesh(mesh) {
  if (solidMesh) { modelGroup.remove(solidMesh); solidMesh.geometry.dispose(); solidMesh = null; }
  if (edgeLines) { modelGroup.remove(edgeLines); edgeLines.geometry.dispose(); edgeLines = null; }
  currentBBox = mesh?.bbox || null;
  currentVolume = (typeof mesh?.volume === 'number') ? mesh.volume : null;
  const empty = !$('emptyState').hidden;
  if (!mesh || !mesh.vertices?.length) {
    $('emptyState').hidden = false;
    $('measureLabel').textContent = 'No geometry yet';
    return;
  }
  const geo = new THREE.BufferGeometry();
  const hasNormals = mesh.normals?.length === mesh.vertices.length;
  if (hasNormals) {
    geo.setAttribute('position', new THREE.Float32BufferAttribute(mesh.vertices, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(mesh.normals, 3));
    if (mesh.triangles?.length) {
      const tris = mesh.triangles instanceof Uint32Array ? mesh.triangles : new Uint32Array(mesh.triangles);
      geo.setIndex(new THREE.BufferAttribute(tris, 1));
    }
  } else if (mesh.triangles?.length) {
    // No normals (build123d backend mesh): expand to a triangle soup and
    // compute flat per-face normals — crisp CAD edges instead of smeared
    // smooth shading across teeth/fillets.
    const V = mesh.vertices, T = mesh.triangles;
    const soup = new Float32Array(T.length * 3);
    for (let i = 0; i < T.length; i++) {
      const s = T[i] * 3;
      soup[i * 3] = V[s]; soup[i * 3 + 1] = V[s + 1]; soup[i * 3 + 2] = V[s + 2];
    }
    geo.setAttribute('position', new THREE.BufferAttribute(soup, 3));
    geo.computeVertexNormals();
  } else {
    geo.setAttribute('position', new THREE.Float32BufferAttribute(mesh.vertices, 3));
    geo.computeVertexNormals();
  }
  solidMesh = new THREE.Mesh(geo, solidMaterial);
  modelGroup.add(solidMesh);
  if (mesh.edgeLines?.length) {
    const eg = new THREE.BufferGeometry();
    eg.setAttribute('position', new THREE.Float32BufferAttribute(mesh.edgeLines, 3));
    edgeLines = new THREE.LineSegments(eg, edgeMaterial);
    edgeLines.visible = $('edgesToggle')?.checked !== false;
    modelGroup.add(edgeLines);
  }
  $('emptyState').hidden = true;
  if (currentBBox) {
    const sz = Math.max(currentBBox.max[0] - currentBBox.min[0], currentBBox.max[1] - currentBBox.min[1], currentBBox.max[2] - currentBBox.min[2]);
    const refit = empty || !applyMesh.fitted || !applyMesh.fitSize ||
      sz > applyMesh.fitSize * 1.8 || sz < applyMesh.fitSize * 0.55;
    if (refit) { fitCamera(currentBBox); applyMesh.fitted = true; applyMesh.fitSize = sz; }
  }
  const [mn, mx] = [currentBBox.min, currentBBox.max];
  const dims = [mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]];
  $('measureLabel').textContent =
    `${fmt(dims[0])} × ${fmt(dims[1])} × ${fmt(dims[2])} mm` +
    (currentVolume != null ? ` · Vol ${fmt(currentVolume / 1000, 2)} cm³` : '');
  applySection();
  // keep ground grid under the part
  if (currentBBox) grid.position.y = 0;
}
$('gridToggle')?.addEventListener('change', () => {});

/* ---------------- prompt ---------------- */
function localParse(text, statusOverride) {
  let result;
  try { result = parsePrompt(text, clone(state.features)); }
  catch (e) { setStatus(`Prompt parsing failed: ${e.message}`); return false; }
  pushUndo();
  state.features = result.features;
  state.selectedId = state.features[state.features.length - 1]?.id || null;
  codeDirty = false;
  renderTree(); updateCodeView(true); scheduleRebuild(true); schedulePersist();
  setStatus(statusOverride || result.message || 'Built from prompt.', 6000);
  return true;
}
async function buildFromPrompt() {
  const text = $('promptInput').value.trim();
  if (!text) { setStatus('Describe a part first — or click an example chip.'); return; }
  const buildBtn = $('buildBtn');
  const useLlm = !!$('useLlmToggle')?.checked;
  if (isBackendEngine() && useLlm) {
    let s = null;
    try { s = loadSettings(); } catch { s = null; }
    if (s && isConfigured(s)) {
      setStatus(`Asking backend LLM (${s.model})…`);
      if (buildBtn) buildBtn.disabled = true;
      try {
        const res = await backendGenerate({ prompt: text, llm: s, backendUrl: backendSettings.backendUrl });
        if (!res?.code) throw new Error('Backend returned no code');
        applyCodeDesignPython(res.code, res.mesh || null);
        setStatus('Backend generated + built (build123d).');
        return;
      } catch (e) {
        localParse(text, `Backend LLM failed (${e.message}) — used local parser instead.`);
        return;
      } finally {
        if (buildBtn) buildBtn.disabled = false;
      }
    }
    if (!s || !isConfigured(s)) {
      localParse(text, 'LLM used but no endpoint/model configured — used local parser instead. Open LLM settings to configure an endpoint.');
      return;
    }
  }
  if (useLlm) {
    let s = null;
    try { s = loadSettings(); } catch { s = null; }
    if (!s || !isConfigured(s)) {
      localParse(text, 'LLM used but no endpoint/model configured — used local parser instead. Open LLM settings to configure an endpoint.');
      return;
    }
    setStatus(`Asking ${s.model}…`);
    if (buildBtn) buildBtn.disabled = true;
    try {
      const currentCode = state.features.length ? featuresToCode(state.features) : null;
      const res = await generateCad({ prompt: text, currentCode, settings: s });
      if (res?.code) {
        applyCodeDesign(res.code);
        setStatus('LLM generated code — running on kernel.');
        return;
      }
      if (Array.isArray(res?.features) && res.features.length) {
        pushUndo();
        state.features = res.features.map((rf) => { try { return makeFeature(rf.type, rf.params || {}, rf.name); } catch { return null; } }).filter(Boolean);
        if (!state.features.length) throw new Error('No valid features in LLM reply');
        state.selectedId = state.features[state.features.length - 1]?.id || null;
        codeDirty = false;
        renderTree(); updateCodeView(true); scheduleRebuild(true); schedulePersist();
        setStatus('Built from LLM feature list.');
        return;
      }
      throw new Error('Empty LLM reply');
    } catch (e) {
      localParse(text, `LLM failed (${e.message}) — used local parser instead.`);
    } finally {
      if (buildBtn) buildBtn.disabled = false;
    }
    return;
  }
  localParse(text);
}
$('buildBtn')?.addEventListener('click', buildFromPrompt);
$('promptInput')?.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); buildFromPrompt(); }
});
/* Delegated so example chips anywhere in the DOM (prompt card, viewport
   empty state, or injected later) fill the prompt and build. */
document.addEventListener('click', (e) => {
  const chip = e.target.closest?.('[data-example]');
  if (!chip || !chip.dataset.example) return;
  $('promptInput').value = chip.dataset.example;
  buildFromPrompt();
});
if (Array.isArray(EXAMPLE_PROMPTS) && !$('promptExamples')?.children.length) {
  $('promptExamples').innerHTML = EXAMPLE_PROMPTS.map((t) =>
    `<button class="chip" type="button" title="${esc(t)}" data-example="${esc(t)}">${esc(t.slice(0, 28))}…</button>`).join('');
}

/* ---------------- header: project, branches, new ---------------- */
$('projectName')?.addEventListener('change', (e) => {
  state.projectName = e.target.value.trim() || 'Untitled Part';
  const dt = $('drawingTitle'); if (dt) dt.value = state.projectName;
  schedulePersist();
});
$('saveBranchBtn')?.addEventListener('click', () => {
  const name = window.prompt('Branch name (local snapshot):', state.branch);
  if (!name) return;
  const clean = name.trim().replace(/[^\w\- ]+/g, '').slice(0, 40);
  if (!clean) { setStatus('Invalid branch name.'); return; }
  state.branch = clean;
  persist(); refreshBranchSelect();
  setStatus(`Saved branch “${clean}”. Switch branches from the header select.`);
});
$('branchSelect')?.addEventListener('change', (e) => {
  const name = e.target.value;
  const br = state.branches[name];
  if (!br) return;
  pushUndo();
  state.branch = name;
  state.features = clone(br.features);
  state.selectedId = state.features[0]?.id || null;
  renderTree(); updateCodeView(true); scheduleRebuild(true); persist();
  setStatus(`Loaded branch “${name}”.`);
});
$('newBtn')?.addEventListener('click', () => {
  if (!window.confirm('Start a new project? Current branch will be reset to the starter plate (undo can restore).')) return;
  pushUndo();
  state.features = defaultFeatures();
  state.selectedId = state.features[0]?.id || null;
  $('projectName').value = 'Untitled Part';
  state.projectName = 'Untitled Part';
  applyMesh.fitted = false;
  renderTree(); updateCodeView(true); scheduleRebuild(true); schedulePersist();
});

/* ---------------- material ---------------- */
const PRESETS = {
  aluminum: { color: '#c8ccd2', metalness: 0.9, roughness: 0.35 },
  steel: { color: '#9aa1a9', metalness: 0.95, roughness: 0.3 },
  plastic: { color: '#2563eb', metalness: 0.0, roughness: 0.5 },
  brass: { color: '#c9a227', metalness: 1.0, roughness: 0.3 },
  copper: { color: '#b87333', metalness: 1.0, roughness: 0.32 },
  chrome: { color: '#e8ecf1', metalness: 1.0, roughness: 0.08 },
  rubber: { color: '#232326', metalness: 0.0, roughness: 0.9 },
};
function applyMaterial() {
  const m = state.material;
  solidMaterial.color.set(m.color);
  solidMaterial.metalness = m.metalness;
  solidMaterial.roughness = m.roughness;
  solidMaterial.needsUpdate = true;
}
function syncMaterialUI() {
  const m = state.material;
  $('materialSelect').value = m.preset in PRESETS || m.preset === 'custom' ? m.preset : 'custom';
  $('colorInput').value = m.color;
  $('colorValue').textContent = m.color.toUpperCase();
  $('metalnessRange').value = m.metalness;
  $('metalnessValue').textContent = Number(m.metalness).toFixed(2);
  $('roughnessRange').value = m.roughness;
  $('roughnessValue').textContent = Number(m.roughness).toFixed(2);
  applyMaterial();
}
$('materialSelect')?.addEventListener('change', (e) => {
  state.material.preset = e.target.value;
  const p = PRESETS[e.target.value];
  if (p) Object.assign(state.material, p);
  syncMaterialUI(); schedulePersist();
});
$('colorInput')?.addEventListener('input', (e) => {
  state.material.color = e.target.value;
  state.material.preset = 'custom';
  $('materialSelect').value = 'custom';
  $('colorValue').textContent = e.target.value.toUpperCase();
  applyMaterial(); schedulePersist();
});
$('metalnessRange')?.addEventListener('input', (e) => {
  state.material.metalness = Number(e.target.value);
  $('metalnessValue').textContent = Number(e.target.value).toFixed(2);
  applyMaterial(); schedulePersist();
});
$('roughnessRange')?.addEventListener('input', (e) => {
  state.material.roughness = Number(e.target.value);
  $('roughnessValue').textContent = Number(e.target.value).toFixed(2);
  applyMaterial(); schedulePersist();
});

/* ---------------- downloads ---------------- */
function safeName(ext) {
  const base = (state.projectName || 'opencadx-part').trim().replace(/[^\w\- ]+/g, '').replace(/\s+/g, '-').toLowerCase() || 'opencadx-part';
  return `${base}.${ext}`;
}
function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
}
async function exportKernel(format, ext, mime) {
  setStatus(`Exporting ${format.toUpperCase()}…`);
  if (isBackendEngine()) {
    try {
      const code = currentDesignCodePython();
      currentPython = code;
      const blob = await backendExport({ code, format, backendUrl: backendSettings.backendUrl });
      download(blob, safeName(ext));
      setStatus(`Downloaded ${safeName(ext)}`);
    } catch (e) { setStatus(`Export failed: ${e.message}`); }
    return;
  }
  try {
    const res = await kernelCall('export', { features: clone(state.features), format }, 300000);
    const blob = res.blob instanceof Blob ? res.blob : new Blob([res.data], { type: mime });
    download(blob, safeName(ext));
    setStatus(`Downloaded ${safeName(ext)}`);
  } catch (e) { setStatus(`Export failed: ${e.message}`); }
}
$('exportStep')?.addEventListener('click', () => exportKernel('step', 'step', 'model/step'));
$('exportStl')?.addEventListener('click', () => exportKernel('stl', 'stl', 'model/stl'));
$('exportGlb')?.addEventListener('click', async () => {
  if (!solidMesh) { setStatus('Nothing to export — build the part first.'); return; }
  setStatus('Exporting GLB…');
  try {
    const exporter = new GLTFExporter();
    const sceneCopy = modelGroup.clone(true);
    const result = await exporter.parseAsync(sceneCopy, { binary: true });
    download(new Blob([result], { type: 'model/gltf-binary' }), safeName('glb'));
    setStatus(`Downloaded ${safeName('glb')}`);
  } catch (e) { setStatus(`GLB export failed: ${e.message}`); }
});
$('exportPng')?.addEventListener('click', () => {
  renderer.render(scene, camera);
  const canvas = renderer.domElement;
  if (canvas && typeof canvas.toBlob === 'function') {
    canvas.toBlob((blob) => {
      if (!blob) { setStatus('PNG export failed.'); return; }
      download(blob, safeName('png'));
      setStatus(`Downloaded ${safeName('png')}`);
    }, 'image/png');
  } else {
    setStatus('PNG export failed.');
  }
});
$('exportJson')?.addEventListener('click', () => {
  const data = {
    app: 'OpenCadX', version: 1, projectName: state.projectName,
    branch: state.branch, features: state.features, material: state.material,
    exportedAt: new Date().toISOString(),
  };
  download(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), safeName('json'));
  setStatus(`Downloaded ${safeName('json')}`);
});
$('importFile')?.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!Array.isArray(data.features)) throw new Error('No features array in this file.');
    pushUndo();
    state.features = data.features;
    if (data.projectName) { state.projectName = data.projectName; $('projectName').value = data.projectName; }
    if (data.material) { state.material = { ...state.material, ...data.material }; syncMaterialUI(); }
    state.selectedId = state.features[0]?.id || null;
    applyMesh.fitted = false;
    renderTree(); updateCodeView(true); scheduleRebuild(true); schedulePersist();
    setStatus(`Imported ${file.name}.`);
  } catch (err) { setStatus(`Import failed: ${err.message}`); }
});

/* ---------------- drawing sheet ---------------- */
let lastDrawingSvg = '';
function parseViewBox(vb) {
  const p = String(vb || '0 0 100 100').trim().split(/[\s,]+/).map(Number);
  return { x: p[0] || 0, y: p[1] || 0, w: Math.max(Math.abs(p[2] || 100), 0.001), h: Math.max(Math.abs(p[3] || 100), 0.001) };
}
function pathsToSvg(paths, cls) {
  return (paths || []).map((p) => {
    if (typeof p !== 'string') return '';
    return p.trim().startsWith('<') ? p : `<path class="${cls}" d="${esc(p)}"/>`;
  }).join('');
}
function buildDrawingSvg(views) {
  const W = 297, H = 210;
  const bb = currentBBox;
  const dims = bb ? [bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]] : [0, 0, 0];
  const boxes = {
    top: { x: 18, y: 16, w: 122, h: 52, label: 'TOP' },
    front: { x: 18, y: 80, w: 122, h: 82, label: 'FRONT' },
    right: { x: 152, y: 80, w: 44, h: 82, label: 'RIGHT' },
    iso: { x: 208, y: 80, w: 74, h: 82, label: 'ISO' },
  };
  let body = '';
  const placed = {};
  for (const [name, box] of Object.entries(boxes)) {
    const v = views?.[name];
    const vb = parseViewBox(v?.viewBox);
    const s = Math.min(box.w / vb.w, box.h / vb.h) * 0.94;
    const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
    const vx = vb.x + vb.w / 2, vy = vb.y + vb.h / 2;
    placed[name] = { cx, cy, s, w: vb.w * s, h: vb.h * s, box };
    body += `<g transform="translate(${cx} ${cy}) scale(${s} ${-s}) translate(${-vx} ${-vy})">`;
    body += `<g fill="none" stroke="#111" stroke-width="${1.2 / s}" stroke-linecap="round">${pathsToSvg(v?.visible, 'vis')}</g>`;
    body += `<g fill="none" stroke="#888" stroke-width="${0.8 / s}" stroke-dasharray="${3 / s} ${2 / s}">${pathsToSvg(v?.hidden, 'hid')}</g>`;
    body += '</g>';
    body += `<text x="${box.x + 2}" y="${box.y + 9}" font-size="6" fill="#333" font-family="sans-serif">${box.label}</text>`;
    body += `<rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}" fill="none" stroke="#bbb" stroke-width="0.3"/>`;
  }
  // dimensions (third-angle layout): front width, front height, top depth
  const dim = (x1, y1, x2, y2, text, tx, ty) =>
    `<g stroke="#555" stroke-width="0.4"><line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>` +
    `<line x1="${x1}" y1="${y1 - 2}" x2="${x1}" y2="${y1 + 2}"/><line x1="${x2}" y1="${y2 - 2}" x2="${x2}" y2="${y2 + 2}"/></g>` +
    `<text x="${tx}" y="${ty}" font-size="5.5" fill="#333" text-anchor="middle" font-family="sans-serif">${esc(text)}</text>`;
  if (placed.front && bb) {
    const f = placed.front;
    body += dim(f.cx - f.w / 2, f.box.y + f.box.h + 5, f.cx + f.w / 2, f.box.y + f.box.h + 5, `${fmt(dims[0], 1)}`, f.cx, f.box.y + f.box.h + 10);
    body += `<g stroke="#555" stroke-width="0.4"><line x1="${f.box.x + f.box.w + 5}" y1="${f.cy - f.h / 2}" x2="${f.box.x + f.box.w + 5}" y2="${f.cy + f.h / 2}"/></g>` +
      `<text x="${f.box.x + f.box.w + 8}" y="${f.cy}" font-size="5.5" fill="#333" font-family="sans-serif" transform="rotate(-90 ${f.box.x + f.box.w + 8} ${f.cy})" text-anchor="middle">${fmt(dims[2], 1)}</text>`;
  }
  if (placed.top && bb) {
    const t = placed.top;
    body += dim(t.cx - t.w / 2, t.box.y + t.box.h + 5, t.cx + t.w / 2, t.box.y + t.box.h + 5, `${fmt(dims[1], 1)}`, t.cx, t.box.y + t.box.h + 10);
  }
  const title = ($('drawingTitle')?.value || '').trim() || state.projectName || 'Part';
  const date = new Date().toISOString().slice(0, 10);
  body += `<g font-family="sans-serif" font-size="6" fill="#222">
    <rect x="177" y="172" width="112" height="30" fill="none" stroke="#333" stroke-width="0.5"/>
    <line x1="177" y1="182" x2="289" y2="182" stroke="#999" stroke-width="0.3"/>
    <line x1="177" y1="192" x2="289" y2="192" stroke="#999" stroke-width="0.3"/>
    <text x="181" y="180" font-weight="bold">${esc(title)}</text>
    <text x="181" y="190">Units: mm · Third-angle projection · Scale: fitted</text>
    <text x="181" y="200">Drawn by OpenCadX · ${date} · Rev A</text></g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}mm" height="${H}mm" role="img" aria-label="Engineering drawing">
    <rect x="0" y="0" width="${W}" height="${H}" fill="#fff"/>
    <rect x="6" y="6" width="${W - 12}" height="${H - 12}" fill="none" stroke="#111" stroke-width="0.8"/>
    ${body}</svg>`;
}
async function openDrawing() {
  if (!state.features.some((f) => !f.suppressed)) { setStatus('Build a part first, then open the drawing.'); return; }
  setStatus('Generating drawing views on the kernel…');
  try {
    const res = await kernelCall('project', { features: clone(state.features) }, 300000);
    lastDrawingSvg = buildDrawingSvg(res.views || {});
    $('drawingSvgWrap').innerHTML = lastDrawingSvg;
    const dt = $('drawingTitle'); if (dt && !dt.value) dt.value = state.projectName;
    const dlg = $('drawingDialog');
    if (dlg && !dlg.open) dlg.showModal();
    setStatus('Drawing ready — download SVG or print to PDF.');
  } catch (e) { setStatus(`Drawing failed: ${e.message}`); }
}
$('exportDrawing')?.addEventListener('click', openDrawing);
$('drawingTitle')?.addEventListener('change', () => { /* applied on next open */ });
$('closeDrawingBtn')?.addEventListener('click', () => $('drawingDialog')?.close());
$('downloadDrawingBtn')?.addEventListener('click', () => {
  if (!lastDrawingSvg) return;
  download(new Blob([lastDrawingSvg], { type: 'image/svg+xml' }), safeName('drawing.svg').replace(/\.svg$/, '') + '-drawing.svg');
  setStatus('Downloaded drawing SVG.');
});
$('printDrawingBtn')?.addEventListener('click', () => {
  if (!lastDrawingSvg) return;
  const w = window.open('', '_blank');
  if (!w) { setStatus('Pop-up blocked — allow pop-ups to print, or download the SVG.'); return; }
  w.document.write(`<!DOCTYPE html><html><head><title>${esc(state.projectName)} — drawing</title>
    <style>@page{size:A4 landscape;margin:8mm}body{margin:0}svg{width:100%;height:auto}</style></head>
    <body>${lastDrawingSvg}</body></html>`);
  w.document.close();
  w.focus();
  setTimeout(() => w.print(), 250);
});

/* ---------------- LLM settings dialog ---------------- */
function llmStatus(text, stateName) {
  const el = $('llmStatus');
  if (!el) return;
  el.textContent = text;
  if (stateName) el.dataset.state = stateName;
  else delete el.dataset.state;
}
function llmFieldValues() {
  return {
    endpoint: $('llmEndpoint')?.value.trim() || '',
    model: $('llmModel')?.value.trim() || '',
    apiKey: $('llmKey')?.value.trim() || '',
  };
}
let lastPresetSuggestion = null;
function backendStatus(text, stateName) {
  const el = $('backendStatus');
  if (!el) return;
  el.textContent = text;
  if (stateName) el.dataset.state = stateName;
  else delete el.dataset.state;
}
function backendFieldValues() {
  return {
    engine: $('kernelEngine')?.value || 'browser',
    backendUrl: $('backendUrl')?.value.trim() || '',
  };
}
function engineHintText(engine) {
  return engine === 'backend'
    ? 'Backend builds run locally via build123d (backend/server.py on 127.0.0.1:8765). Save settings to apply.'
    : 'Browser kernel (OpenCascade WASM) is used; the local backend is not contacted.';
}
function updateBackendStatusHint() {
  const engine = $('kernelEngine')?.value || backendSettings.engine;
  backendStatus(engineHintText(engine), 'muted');
}
export function updateEngineHint(engine) {
  const el = $('engineHint');
  if (!el) return;
  const eng = engine || backendSettings?.engine || 'browser';
  el.textContent = eng === 'backend'
    ? 'CAD kernel: Local build123d backend (127.0.0.1:8765).'
    : 'CAD kernel: Browser (OpenCascade WASM) — no server needed.';
}
function populateBackendFields() {
  try { backendSettings = loadBackendSettings(); } catch { /* keep current */ }
  if ($('kernelEngine')) $('kernelEngine').value = backendSettings.engine || 'browser';
  if ($('backendUrl')) $('backendUrl').value = backendSettings.backendUrl || 'http://127.0.0.1:8765';
  updateBackendStatusHint();
}
function populatePresetSelect() {
  const sel = $('llmPreset');
  if (!sel) return;
  const cur = sel.value || '';
  sel.innerHTML = '';
  const custom = document.createElement('option');
  custom.value = '';
  custom.textContent = 'Custom…';
  sel.appendChild(custom);
  for (const p of (Array.isArray(LLM_PRESETS) ? LLM_PRESETS : [])) {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = p.label;
    sel.appendChild(o);
  }
  sel.value = [...sel.options].some((o) => o.value === cur) ? cur : '';
}
function presetById(id) {
  return (Array.isArray(LLM_PRESETS) ? LLM_PRESETS : []).find((p) => p.id === id) || null;
}
function presetByEndpoint(endpoint) {
  const norm = String(endpoint || '').trim().replace(/\/+$/, '');
  if (!norm) return null;
  return (Array.isArray(LLM_PRESETS) ? LLM_PRESETS : []).find((p) => p.endpoint.replace(/\/+$/, '') === norm) || null;
}
function syncPresetFromEndpoint(endpoint) {
  const sel = $('llmPreset');
  if (!sel) return null;
  const p = presetByEndpoint(endpoint);
  sel.value = p ? p.id : '';
  const hint = $('llmPresetHint');
  if (hint) hint.textContent = p ? (p.hint || '') : '';
  return p;
}
function onPresetChange() {
  const p = presetById($('llmPreset')?.value || '');
  const hint = $('llmPresetHint');
  if (!p) {
    if (hint) hint.textContent = '';
    lastPresetSuggestion = null;
    return;
  }
  if ($('llmEndpoint')) $('llmEndpoint').value = p.endpoint;
  const modelEl = $('llmModel');
  const cur = modelEl ? modelEl.value.trim() : '';
  const presetModels = LLM_PRESETS.map((x) => x.model);
  if (modelEl && (!cur || presetModels.includes(cur) || cur === lastPresetSuggestion)) {
    modelEl.value = p.model;
    lastPresetSuggestion = p.model;
  }
  if (hint) hint.textContent = p.hint || '';
}
function populateLlmDialog() {
  let s = null;
  try { s = loadSettings(); } catch { s = null; }
  const settings = s || {};
  populatePresetSelect();
  if ($('llmEndpoint')) $('llmEndpoint').value = settings.endpoint || '';
  if ($('llmModel')) $('llmModel').value = settings.model || '';
  if ($('llmKey')) $('llmKey').value = settings.apiKey || '';
  const matched = syncPresetFromEndpoint(settings.endpoint || '');
  lastPresetSuggestion = matched && (settings.model || '') === matched.model ? matched.model : null;
  populateBackendFields();
  let configured = false;
  try { configured = !!isConfigured(settings); } catch { configured = false; }
  llmStatus(
    configured
      ? `Configured — ${settings.model || settings.endpoint}. Close and Build with “Use my LLM” on.`
      : 'Not configured — the local prompt parser is used.',
    configured ? 'ok' : 'muted',
  );
}
function openLlmDialog() {
  populateLlmDialog();
  const dlg = $('llmDialog');
  if (dlg && !dlg.open) dlg.showModal();
}
$('llmSettingsBtn')?.addEventListener('click', openLlmDialog);
$('llmCloseBtn')?.addEventListener('click', () => $('llmDialog')?.close());
$('llmDialog')?.addEventListener('close', () => updateEngineHint(backendSettings.engine));
$('llmSaveBtn')?.addEventListener('click', () => {
  const prevEngine = backendSettings.engine;
  try {
    saveSettings(llmFieldValues());
    backendSettings = saveBackendSettings(backendFieldValues());
  } catch (e) {
    llmStatus(`Save failed: ${e.message}`, 'error');
    return;
  }
  llmStatus('Saved. Close and Build with “Use my LLM” on.', 'ok');
  setStatus('LLM settings saved.');
  updateBackendStatusHint();
  updateEngineHint(backendSettings.engine);
  if (backendSettings.engine !== prevEngine) {
    updateCodeView(true);
    if (isBackendEngine()) {
      scheduleRebuild(true);
    } else {
      ensureKernel().then((ok) => { if (ok) rebuild(); });
    }
  }
});
$('llmClearBtn')?.addEventListener('click', () => {
  const prevEngine = backendSettings.engine;
  try { clearSettings(); } catch { /* still reset the fields below */ }
  let cleared = { engine: 'browser', backendUrl: 'http://127.0.0.1:8765' };
  try { cleared = clearBackendSettings(); } catch { /* keep defaults */ }
  backendSettings = cleared;
  if ($('llmEndpoint')) $('llmEndpoint').value = '';
  if ($('llmModel')) $('llmModel').value = '';
  if ($('llmKey')) $('llmKey').value = '';
  if ($('llmPreset')) $('llmPreset').value = '';
  if ($('llmPresetHint')) $('llmPresetHint').textContent = '';
  lastPresetSuggestion = null;
  if ($('kernelEngine')) $('kernelEngine').value = 'browser';
  if ($('backendUrl')) $('backendUrl').value = cleared.backendUrl || 'http://127.0.0.1:8765';
  llmStatus('Cleared — the local prompt parser is used. Backend reset to browser defaults.', 'muted');
  updateBackendStatusHint();
  updateEngineHint(backendSettings.engine);
  if (prevEngine !== backendSettings.engine) {
    updateCodeView(true);
    ensureKernel().then((ok) => { if (ok) rebuild(); });
  }
});
$('llmPreset')?.addEventListener('change', onPresetChange);
$('llmEndpoint')?.addEventListener('input', (e) => { syncPresetFromEndpoint(e.target.value); });
$('kernelEngine')?.addEventListener('change', (e) => { updateBackendStatusHint(); updateEngineHint(e.target.value); });
$('backendTestBtn')?.addEventListener('click', async () => {
  const btn = $('backendTestBtn');
  if (btn) btn.disabled = true;
  backendStatus('Testing backend…', 'muted');
  try {
    const url = $('backendUrl')?.value.trim() || backendSettings.backendUrl;
    const health = await backendHealth(url);
    backendStatus(`Backend reachable — build123d ${(health && health.build123d != null) ? health.build123d : 'unknown'}`, 'ok');
  } catch (e) {
    backendStatus(`Backend unreachable: ${e.message} (is backend/server.py running?)`, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
});
populatePresetSelect();
populateBackendFields();
$('llmTestBtn')?.addEventListener('click', async () => {
  const btn = $('llmTestBtn');
  if (btn) btn.disabled = true;
  llmStatus('Testing connection…', 'muted');
  try {
    const res = await testConnection(llmFieldValues());
    if (res?.ok) {
      const via = res.via ? ` (${res.via})` : '';
      const detail = res.detail ? ` — ${res.detail}` : '';
      llmStatus(`Connected${via}${detail}`, 'ok');
    } else {
      llmStatus(`Connection failed: ${res?.detail || 'unknown error'}`, 'error');
    }
  } catch (e) {
    llmStatus(`Connection failed: ${e.message}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
});

/* ---------------- shortcuts dialog ---------------- */
$('shortcutsBtn')?.addEventListener('click', () => {
  const dlg = $('shortcutsDialog');
  if (dlg && !dlg.open) dlg.showModal();
});
$('shortcutsCloseBtn')?.addEventListener('click', () => $('shortcutsDialog')?.close());

/* ---------------- keyboard ---------------- */
document.addEventListener('keydown', (e) => {
  const tag = (e.target?.tagName || '').toLowerCase();
  const typing = tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !typing) { e.preventDefault(); e.shiftKey ? doRedo() : doUndo(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y' && !typing) { e.preventDefault(); doRedo(); return; }
  if ((e.key === 'Delete' || e.key === 'Backspace') && !typing && state.selectedId) {
    e.preventDefault();
    pushUndo();
    const i = state.features.findIndex((f) => f.id === state.selectedId);
    if (i >= 0) state.features.splice(i, 1);
    state.selectedId = state.features[0]?.id || null;
    renderTree(); scheduleRebuild(true); schedulePersist();
  }
  /* Single-key shortcuts: only when not typing, not with modifiers, and
     not while a dialog is open (Escape closes dialogs natively). */
  if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
  if (document.querySelector('dialog[open]')) return;
  if (e.key >= '1' && e.key <= '4') {
    const view = ['iso', 'top', 'front', 'right'][Number(e.key) - 1];
    document.querySelector(`#viewBar [data-view="${view}"]`)?.click();
    return;
  }
  const shortcutKey = e.key.toLowerCase();
  if (shortcutKey === 'f') {
    if (currentBBox) fitCamera(currentBBox);
  } else if (shortcutKey === 'g') {
    const t = $('gridToggle');
    if (t) { t.checked = !t.checked; t.dispatchEvent(new Event('change', { bubbles: true })); }
  } else if (shortcutKey === 'e') {
    const t = $('edgesToggle');
    if (t) { t.checked = !t.checked; t.dispatchEvent(new Event('change', { bubbles: true })); }
  }
});

/* ---------------- init ---------------- */
async function init() {
  loadPersisted();
  $('projectName').value = state.projectName;
  const dt = $('drawingTitle'); if (dt) dt.value = state.projectName;
  if (state.branches[state.branch]?.features?.length) {
    state.features = clone(state.branches[state.branch].features);
  } else {
    state.features = defaultFeatures();
    state.branches[state.branch] = { features: state.features, savedAt: Date.now() };
  }
  state.selectedId = state.features[0]?.id || null;
  refreshBranchSelect();
  syncMaterialUI();
  renderTree();
  updateCodeView(true);
  refreshUndoButtons();
  updateEngineHint();
  let ok = false;
  if (isBackendEngine()) {
    try { await backendHealth(backendSettings.backendUrl); } catch { /* failure is shown on rebuild */ }
    setKernelStatus('Backend mode', 'ready');
    await rebuild();
    ok = true;
  } else {
    ok = await ensureKernel();
    if (ok) await rebuild();
  }
  setStatus('OpenCadX ready — describe a part or tweak a feature slider.');
  try {
    const q = new URLSearchParams(location.search);
    const promptParam = q.get('prompt');
    if (ok && promptParam && $('promptInput')) {
      $('promptInput').value = promptParam;
      await buildFromPrompt();
    }
    if (q.get('settings') === '1') openLlmDialog();
  } catch { /* ignore malformed URL params */ }
}
init();
