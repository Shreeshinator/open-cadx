// OpenCadX LLM compatibility layer (OpenAI-compatible Chat Completions).
// Plain ES module: no imports, no DOM; browser fetch/localStorage only.
// The model returns CAD code (`const main = (cad) => shape`) or feature JSON;
// the app executes it locally against the Replicad kernel (see design-build.js).
//
// Kernel API below was verified against vendor/replicad/dist/replicad.d.ts:
// - makeBaseBox(x,y,z): centred in X/Y, z spans [0,z] (d.ts:1711).
// - makeCylinder(r,h,location?,direction?): Solid along +Z from location (d.ts:1733).
// - drawRoundedRectangle(w,h,r?)/drawCircle(r)/drawPolysides(r,sides) -> Drawing (d.ts:724,910,933).
// - Drawing has NO extrude(); sketchOnPlane(plane, origin?) -> SketchInterface|Sketches,
//   which has extrude(distance) -> Shape3D (d.ts:793-794, 2311, 2431, 2493).
//   Correct chain: cad.drawRoundedRectangle(w,h,r).sketchOnPlane('XY',0).extrude(depth).
// - new cad.Sketcher(plane, origin?).movePointerTo([x,y]).lineTo([x,y])...close() -> Sketch (d.ts:2368,2371-2372,2406).
// - Shape3D: fuse/cut/intersect, translate(x,y,z)|translate([x,y,z]), rotate(deg,pos,dir),
//   fillet(radius) (number = all edges), chamfer(radius), shell(thickness, finderFn) (d.ts:70-144, 2087-2112).

/** localStorage key for persisted LLM settings. */
export const LLM_STORAGE_KEY = 'opencadx.llm.v1';

/** Default LLM settings (apiKey empty = local/keyless endpoint, e.g. Ollama). */
export const DEFAULT_SETTINGS = {
  endpoint: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  apiKey: '',
};

/** Built-in endpoint presets (base URL + suggested model + UI hint). */
export const LLM_PRESETS = [
  { id: 'openai', label: 'OpenAI', endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini', hint: 'Direct OpenAI API key.' },
  { id: 'opencode', label: 'OpenCode (Zen)', endpoint: 'https://opencode.ai/inference/openai/v1', model: 'deepseek-v4.1-flash', hint: 'OpenCode Console/Zen key. Use a chat-completions model (some Zen models are Responses-only).' },
  { id: 'opencode-go', label: 'OpenCode Go', endpoint: 'https://opencode.ai/inference/go/openai/v1', model: 'kimi-k3', hint: 'Go subscription key. Intended for coding agents.' },
  { id: 'openrouter', label: 'OpenRouter', endpoint: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini', hint: 'OpenRouter API key.' },
  { id: 'ollama', label: 'Ollama (local)', endpoint: 'http://localhost:11434/v1', model: 'llama3.1', hint: 'Local Ollama, usually no key needed.' },
];

/** Stable per-install session id sent as x-opencode-session (harmless elsewhere). */
let _sessionId = null;
function llmSessionId() {
  if (_sessionId) return _sessionId;
  try {
    const raw = globalThis.localStorage && globalThis.localStorage.getItem('opencadx.llm.session');
    if (raw && typeof raw === 'string' && raw.trim()) { _sessionId = raw.trim(); return _sessionId; }
  } catch { /* fall through to a fresh in-memory id */ }
  _sessionId = 'opencadx-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  try { globalThis.localStorage.setItem('opencadx.llm.session', _sessionId); } catch { /* best effort */ }
  return _sessionId;
}

/**
 * Normalize a user-supplied base endpoint: trim, strip trailing '/',
 * strip a trailing '/chat/completions', assume https:// when no scheme.
 * Returns '' for empty/non-string input. Never ends with '/'.
 */
export function normalizeEndpoint(u) {
  let s = typeof u === 'string' ? u.trim() : '';
  if (!s) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s.replace(/^\/+/, '');
  s = s.replace(/\/+$/, '');
  if (s.endsWith('/chat/completions')) {
    s = s.slice(0, s.length - '/chat/completions'.length).replace(/\/+$/, '');
  }
  return s;
}

/** Coerce arbitrary input into a clean {endpoint, model, apiKey} (defaults for missing/non-strings). */
function normalizeSettings(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  return {
    endpoint: typeof src.endpoint === 'string' ? normalizeEndpoint(src.endpoint) : DEFAULT_SETTINGS.endpoint,
    model: typeof src.model === 'string' ? src.model.trim() : DEFAULT_SETTINGS.model,
    apiKey: typeof src.apiKey === 'string' ? src.apiKey.trim() : DEFAULT_SETTINGS.apiKey,
  };
}

/** Load settings from localStorage, merged over defaults; defaults on any error. */
export function loadSettings() {
  try {
    const raw = globalThis.localStorage && globalThis.localStorage.getItem(LLM_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ...DEFAULT_SETTINGS };
    return normalizeSettings({ ...DEFAULT_SETTINGS, ...parsed });
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/** Normalize + persist settings; returns the normalized saved copy. */
export function saveSettings(s) {
  const normalized = normalizeSettings(s);
  try {
    globalThis.localStorage.setItem(LLM_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Storage unavailable (private mode/quota): still return the copy.
  }
  return normalized;
}

/** Remove persisted settings (best effort). */
export function clearSettings() {
  try {
    globalThis.localStorage.removeItem(LLM_STORAGE_KEY);
  } catch {
    // best effort
  }
}

/** True when endpoint + model are non-empty (apiKey may be empty for local servers). */
export function isConfigured(s) {
  if (!s || typeof s !== 'object') return false;
  const ep = normalizeEndpoint(s.endpoint);
  if (ep === '' || typeof s.model !== 'string' || s.model.trim() === '') return false;
  // Defaults (OpenAI endpoint + preset model) alone are NOT configured:
  // require an API key, or a non-default endpoint (e.g. local Ollama/LM Studio).
  const hasKey = typeof s.apiKey === 'string' && s.apiKey.trim() !== '';
  return hasKey || ep !== 'https://api.openai.com/v1';
}

/** Full Chat Completions URL for settings: normalized base + '/chat/completions'. */
export function endpointUrl(s) {
  const base = normalizeEndpoint(s && s.endpoint);
  return (base || '') + '/chat/completions';
}

/**
 * System prompt for CAD code generation. Only signatures/chains verified in
 * replicad.d.ts are documented (see header). If currentCode is given, the
 * model is told to revise the FULL program and return a complete new main.
 */
export function buildSystemPrompt(currentCode) {
  const lines = [
    "You are a CAD code generator for OpenCadX (Replicad/OpenCascade). Units: mm, angles: degrees.",
    "Reply with ONLY one ```js fenced block and no prose outside it, containing:",
    "const main = (cad) => { ...; return shape; };",
    "",
    "API - cad is the Replicad namespace:",
    "- cad.makeBaseBox(x,y,z): centred in X/Y, z spans 0..z.",
    "- cad.makeCylinder(radius,height,[x,y,z]): Solid along +Z from that base point, spanning z..z+height. cad.makeSphere(radius): centred at origin.",
    "- Drawings are 2D and centred at origin: cad.drawRoundedRectangle(w,h,r?), cad.drawRectangle (same), cad.drawCircle(r), cad.drawPolysides(radius,sides).",
    "- A Drawing has no extrude. Correct chain: cad.drawRoundedRectangle(w,h,r).sketchOnPlane('XY',0).extrude(depth). Planes 'XY'|'XZ'|'YZ'; numeric origin offsets along the plane normal.",
    "- Sketcher: const sk=new cad.Sketcher('XY',0); sk.movePointerTo([x,y]).lineTo([x,y])...; sk.close().extrude(depth);",
    "- Shape3D ops return a NEW shape: s.fuse(o), s.cut(o), s.intersect(o), s.translate(x,y,z) or s.translate([x,y,z]), s.rotate(deg,[0,0,0],[0,0,1]), s.fillet(r) (all edges), s.chamfer(r).",
    "- s.shell(thickness,finderFn) removes faces selected by finderFn; prefer cutting an inner box/cylinder instead.",
    "Rules:",
    "- Always reassign results (s=s.cut(...)); translate/rotate consume the source, never reuse the old variable afterwards.",
    "- Holes: cut oversize cylinders, e.g. for a plate z 0..h: s.cut(cad.makeCylinder(r,h+2,[x,y,-1])).",
    "- Plain JS only (loops/Math ok); no imports/DOM. Return one Shape3D.",
    "",
    "Example - plate 100x60x8 with 4x Dia6 holes:",
    "const main=(cad)=>{let s=cad.makeBaseBox(100,60,8);for(const[x,y]of[[-42,-22],[42,-22],[42,22],[-42,22]])s=s.cut(cad.makeCylinder(3,10,[x,y,-1]));return s;};",
    "Example - gear-ish extruded polygon with bore:",
    "const main=(cad)=>{const sk=new cad.Sketcher('XY',0),pts=[];for(let i=0;i<24;i++){const a=i*Math.PI/12,r=i%2?18:22;pts.push([r*Math.cos(a),r*Math.sin(a)]);}sk.movePointerTo(pts[0]);for(let i=1;i<24;i++)sk.lineTo(pts[i]);let s=sk.close().extrude(10);return s.cut(cad.makeCylinder(4,12,[0,0,-1]));};",
    "Example - flange ring Dia100x12, Dia30 bore, 6x Dia6 holes on Dia80 circle:",
    "const main=(cad)=>{let s=cad.makeCylinder(50,12);s=s.cut(cad.makeCylinder(15,14,[0,0,-1]));for(let i=0;i<6;i++){const a=i*Math.PI/3;s=s.cut(cad.makeCylinder(3,14,[40*Math.cos(a),40*Math.sin(a),-1]));}return s;};",
    "Example - rounded-rectangle sketch extrude:",
    "const main=(cad)=>cad.drawRoundedRectangle(100,60,6).sketchOnPlane('XY',0).extrude(8);",
  ];
  if (typeof currentCode === 'string' && currentCode.trim()) {
    lines.push("");
    lines.push("Revise the FULL program: apply the requested change and return the complete new main, not a diff or snippet.");
  }
  return lines.join("\n");
}

// cad.* calls that mark a code block as CAD code (verified namespace members).
const CAD_CALL_RE = /\bcad\s*\.\s*(makeBaseBox|makeCylinder|makeSphere|makeBox|makeEllipsoid|drawRoundedRectangle|drawRectangle|drawCircle|drawPolysides|drawEllipse|sketchOnPlane|sketchCircle|sketchRectangle|sketchRoundedRectangle|Sketcher|draw)\b/;

function looksLikeCad(code) {
  return /\bmain\b/.test(code) || CAD_CALL_RE.test(code);
}

/**
 * Extract CAD code from a model reply, or null.
 * Prefers the first fenced block (js/javascript/ts/typescript/design/replicad/cad
 * or unlabeled) containing `main` or a cad.* call; then unfenced `const main`
 * (trailing prose after the final '};' stripped); then top-level
 * `return cad.…` style snippets containing a cad.* call and `return`.
 */
export function extractCadCode(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const s = text;

  // 1) Fenced blocks.
  const allowed = new Set(['', 'js', 'javascript', 'ts', 'typescript', 'design', 'replicad', 'cad']);
  const fenceRe = /```([^\n`]*)\r?\n?([\s\S]*?)(?:```|$)/g;
  let m;
  while ((m = fenceRe.exec(s)) !== null) {
    const lang = (m[1].trim().toLowerCase().split(/\s+/)[0] || '');
    if (allowed.has(lang)) {
      const body = m[2].trim();
      if (body && looksLikeCad(body)) return body;
    }
    if (m[0].length === 0) fenceRe.lastIndex += 1;
  }

  // 2) Unfenced `const main` to end, stripping trailing prose after final '};'.
  const constIdx = s.search(/\bconst\s+main\b/);
  if (constIdx >= 0) {
    let code = s.slice(constIdx).replace(/```[\s\S]*$/, '').trim();
    const end = code.lastIndexOf('};');
    if (end >= 0) code = code.slice(0, end + 2);
    code = code.trim();
    return code || null;
  }

  // 2b) Unfenced `function main` (also accepted by the app's buildCode).
  const fnIdx = s.search(/\bfunction\s+main\b/);
  if (fnIdx >= 0) {
    const code = s.slice(fnIdx).replace(/```[\s\S]*$/, '').trim();
    return code || null;
  }

  // 3) Top-level-return style: cad.* calls plus a `return`.
  if (CAD_CALL_RE.test(s) && /\breturn\b/.test(s)) {
    const firstLine = s.split('\n').find((l) => l.trim() !== '');
    let code;
    if (firstLine && /^\s*(const|let|var|return|cad\s*\.)/.test(firstLine)) {
      code = s.trim(); // whole reply already looks like a code snippet
    } else {
      const callIdx = s.search(CAD_CALL_RE);
      const retIdx = s.search(/\breturn\b/);
      let start = Math.min(callIdx, retIdx);
      if (callIdx >= 0 && callIdx < retIdx) start = s.lastIndexOf('\n', callIdx) + 1;
      code = s.slice(start).trim();
    }
    code = code.replace(/```[\s\S]*$/, '').trim();
    return code || null;
  }
  return null;
}

const FEATURE_TYPES = new Set([
  'box', 'cylinder', 'sphere', 'sketchExtrude', 'revolve', 'hole',
  'fillet', 'chamfer', 'shell', 'patternLinear', 'patternCircular', 'code',
]);

/** Validate a parsed value as a feature array; returns normalized copies or null. */
function validateFeatures(value) {
  if (!Array.isArray(value) || value.length === 0) return null;
  const out = [];
  for (const f of value) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) return null;
    if (!FEATURE_TYPES.has(f.type)) return null;
    if (f.params !== undefined &&
        (f.params === null || typeof f.params !== 'object' || Array.isArray(f.params))) {
      return null;
    }
    out.push({ ...f, params: f.params ? { ...f.params } : {} });
  }
  return out;
}

/**
 * Extract a feature list from a model reply, or null.
 * Tries ```json fences first, then the bare [...] substring (first '[' to
 * last ']'). Every entry must have a known `type` and an object `params`.
 */
export function extractFeatureJson(text) {
  if (typeof text !== 'string' || !text.trim()) return null;

  const jsonRe = /```json\b[^\n`]*\r?\n?([\s\S]*?)(?:```|$)/gi;
  let m;
  while ((m = jsonRe.exec(text)) !== null) {
    try {
      const feats = validateFeatures(JSON.parse(m[1].trim()));
      if (feats) return feats;
    } catch {
      // fall through to the bare substring below
    }
    if (m[0].length === 0) jsonRe.lastIndex += 1;
  }

  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start >= 0 && end > start) {
    try {
      return validateFeatures(JSON.parse(text.slice(start, end + 1)));
    } catch {
      return null;
    }
  }
  return null;
}

/** Authorization header object, or {} when no (trimmed) API key is set. */
function authHeaders(settings) {
  const key = settings && typeof settings.apiKey === 'string' ? settings.apiKey.trim() : '';
  return key ? { Authorization: 'Bearer ' + key } : {};
}

/** Best-effort short text snippet of an error response body. */
async function readSnippet(res) {
  try {
    if (!res || typeof res.text !== 'function') return '';
    const t = await res.text();
    return String(t || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  } catch {
    return '';
  }
}

/** Error message from an unknown thrown value. */
function errMessage(e) {
  return e && e.message ? String(e.message) : String(e);
}

/** AbortController combining a timeout with an optional caller signal. */
function abortSetup(timeoutMs, signal) {
  const controller = new AbortController();
  let timer = null;
  let onAbort = null;
  const cleanup = () => {
    if (timer !== null) clearTimeout(timer);
    if (signal && onAbort && typeof signal.removeEventListener === 'function') {
      try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
    }
  };
  if (signal && typeof signal.addEventListener === 'function') {
    if (signal.aborted) {
      try { controller.abort(signal.reason); } catch { controller.abort(); }
    } else {
      onAbort = () => {
        try { controller.abort(signal.reason); } catch { controller.abort(); }
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }
  const ms = Number(timeoutMs);
  if (Number.isFinite(ms) && ms > 0 && !(signal && signal.aborted)) {
    timer = setTimeout(() => {
      const err = new Error('LLM request timed out after ' + ms + ' ms');
      err.name = 'TimeoutError';
      try { controller.abort(err); } catch { controller.abort(); }
    }, ms);
  }
  return { signal: controller.signal, cleanup };
}

/** Join Chat Completions content (string, or array of text parts) into a string. */
function contentFromData(data) {
  const msg = data && Array.isArray(data.choices) ? data.choices[0] && data.choices[0].message : null;
  if (!msg) return null;
  const content = msg.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => {
      if (typeof p === 'string') return p;
      if (p && typeof p.text === 'string') return p.text;
      if (p && typeof p.content === 'string') return p.content;
      return '';
    }).join('');
  }
  if (content === null || content === undefined) return '';
  return String(content);
}

/** Shared POST /chat/completions; returns the assistant content string. */
async function requestChat({ settings, messages, timeoutMs = 60000, signal, extraBody } = {}) {
  const base = normalizeEndpoint(settings && settings.endpoint);
  if (!base) throw new Error('LLM endpoint is not configured');
  const model = settings && typeof settings.model === 'string' ? settings.model.trim() : '';
  if (!model) throw new Error('LLM model is not configured');
  const { signal: fetchSignal, cleanup } = abortSetup(timeoutMs, signal);
  let res;
  try {
    if (fetchSignal.aborted) throw fetchSignal.reason || new Error('Aborted');
    res = await fetch(endpointUrl(settings), {
      method: 'POST',
      // User-Agent is browser-forbidden; never set it. Session header is harmless elsewhere.
      headers: { 'Content-Type': 'application/json', 'x-opencode-session': llmSessionId(), ...authHeaders(settings) },
      body: JSON.stringify({ model, temperature: 0.2, messages, ...(extraBody || {}) }),
      signal: fetchSignal,
    });
  } finally {
    cleanup();
  }
  if (!res || !res.ok) {
    const status = res ? res.status : 'unknown';
    throw new Error('LLM ' + status + ': ' + (await readSnippet(res)));
  }
  let data;
  try {
    data = await res.json();
  } catch (e) {
    throw new Error('LLM returned invalid JSON: ' + errMessage(e));
  }
  const content = contentFromData(data);
  if (content === null) {
    throw new Error('LLM response missing choices[0].message.content');
  }
  return content;
}

/**
 * POST {endpoint}/chat/completions and return the assistant content string.
 * Throws Error(`LLM ${status}: ${snippet}`) on HTTP errors. The caller
 * `signal` and `timeoutMs` (default 60000) are composed into one abort.
 */
export async function chatCompletion({ settings, messages, timeoutMs = 60000, signal } = {}) {
  return requestChat({ settings, messages, timeoutMs, signal });
}

/**
 * Probe an endpoint: GET {base}/models first ({ok:true, via:'models'}); on
 * 401/403 throw an API-key message; on 404 fall back to a tiny chat ping
 * ({ok:true, via:'chat'}); network errors and other statuses throw.
 */
export async function testConnection(settings) {
  const base = normalizeEndpoint(settings && settings.endpoint);
  if (!base) throw new Error('LLM endpoint is not configured');
  const { signal, cleanup } = abortSetup(15000, null);
  let res;
  try {
    res = await fetch(base + '/models', {
      method: 'GET',
      headers: { Accept: 'application/json', ...authHeaders(settings) },
      signal,
    });
  } catch (e) {
    throw new Error('LLM connection failed: ' + errMessage(e));
  } finally {
    cleanup();
  }
  if (res && res.ok) return { ok: true, via: 'models', detail: 'reachable' };
  const status = res ? res.status : 'unknown';
  if (status === 401 || status === 403) {
    const snippet = await readSnippet(res);
    throw new Error('LLM ' + status + ': authentication failed (check your API key)' +
      (snippet ? ': ' + snippet : ''));
  }
  if (status === 404) {
    // Endpoint reachable but no /models route: confirm with a tiny chat call.
    await requestChat({
      settings,
      messages: [{ role: 'user', content: 'ping' }],
      timeoutMs: 15000,
      extraBody: { max_tokens: 1 },
    });
    return { ok: true, via: 'chat', detail: 'reachable' };
  }
  throw new Error('LLM ' + status + ': ' + (await readSnippet(res)));
}

/**
 * Ask the model for CAD: sends system(buildSystemPrompt(currentCode)) + the
 * user prompt (with current code appended when revising), then extracts code
 * (preferred) or feature JSON from the reply.
 * Returns {code, features, text}; throws when neither is usable.
 */
export async function generateCad({ prompt, currentCode = null, settings, signal } = {}) {
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('generateCad: prompt is required');
  }
  const userText = prompt + (currentCode
    ? '\n\nCurrent code:\n```js\n' + currentCode + '\n```'
    : '');
  const messages = [
    { role: 'system', content: buildSystemPrompt(currentCode) },
    { role: 'user', content: userText },
  ];
  const text = await chatCompletion({ settings, messages, signal });
  const code = extractCadCode(text);
  const features = code ? null : extractFeatureJson(text);
  if (!code && !features) {
    throw new Error(
      'Model did not return usable CAD code or feature JSON. Raw reply starts: ' +
      String(text).slice(0, 160));
  }
  return { code, features, text };
}
