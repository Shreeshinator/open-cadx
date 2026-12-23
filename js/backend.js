// OpenCadX local build123d backend client (plain ES module: no imports/DOM).
// Contract (backend server, default http://127.0.0.1:8765):
//   GET  /health -> {ok:true, service, build123d:<ver|null>, python}
//   POST /build {code} -> {ok:true, mesh:{...}, buildMs} | {ok:false, error}
//   POST /export {code, format:"step"|"stl"} -> binary Blob | JSON {ok:false,error}
//   POST /generate {prompt, llm:{endpoint,model,apiKey}|null}
//        -> {ok:true, code:<python>, source:"llm", mesh:{...}} | {ok:false,error,code?}

export const BACKEND_STORAGE_KEY = 'opencadx.backend.v1';

export const DEFAULT_BACKEND_SETTINGS = {
  engine: 'browser',
  backendUrl: 'http://127.0.0.1:8765',
};

/** Normalize a backend base URL: trim, assume http://, strip trailing '/', strip /build|/export|/generate suffix. */
export function normalizeBackendUrl(u) {
  let s = typeof u === 'string' ? u.trim() : '';
  if (!s) return DEFAULT_BACKEND_SETTINGS.backendUrl;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'http://' + s.replace(/^\/+/, '');
  s = s.replace(/\/+$/, '');
  // Tolerate a pasted full endpoint URL (…/build, …/export, …/generate).
  while (/\/(build|export|generate)$/.test(s)) {
    s = s.replace(/\/(build|export|generate)$/, '').replace(/\/+$/, '');
  }
  return s || DEFAULT_BACKEND_SETTINGS.backendUrl;
}

/** Coerce arbitrary input into clean {engine, backendUrl}. */
function normalizeBackendSettings(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  return {
    engine: src.engine === 'backend' ? 'backend' : 'browser',
    backendUrl: typeof src.backendUrl === 'string' && src.backendUrl.trim()
      ? normalizeBackendUrl(src.backendUrl)
      : DEFAULT_BACKEND_SETTINGS.backendUrl,
  };
}

/** Load backend settings from localStorage, merged over defaults; defaults on any error. */
export function loadBackendSettings() {
  try {
    const raw = globalThis.localStorage && globalThis.localStorage.getItem(BACKEND_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_BACKEND_SETTINGS };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ...DEFAULT_BACKEND_SETTINGS };
    return normalizeBackendSettings({ ...DEFAULT_BACKEND_SETTINGS, ...parsed });
  } catch {
    return { ...DEFAULT_BACKEND_SETTINGS };
  }
}

/** Normalize + persist backend settings; returns the normalized saved copy. */
export function saveBackendSettings(s) {
  const normalized = normalizeBackendSettings(s);
  try {
    globalThis.localStorage.setItem(BACKEND_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Storage unavailable (private mode/quota): still return the copy.
  }
  return normalized;
}

/** Remove persisted backend settings (best effort); returns the defaults. */
export function clearBackendSettings() {
  try {
    globalThis.localStorage.removeItem(BACKEND_STORAGE_KEY);
  } catch {
    // best effort
  }
  return { ...DEFAULT_BACKEND_SETTINGS };
}

function errMessage(e) {
  return e && e.message ? String(e.message) : String(e);
}

/** fetch with an AbortController timeout (timeoutMs<=0 = no timeout). */
async function fetchWithTimeout(url, opts = {}, timeoutMs = 0) {
  if (!timeoutMs || timeoutMs <= 0) return fetch(url, opts);
  const controller = new AbortController();
  const timer = setTimeout(() => {
    const err = new Error('Backend request timed out after ' + timeoutMs + ' ms');
    err.name = 'TimeoutError';
    try { controller.abort(err); } catch { /* ignore */ }
  }, timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readJsonSnippet(res) {
  try {
    if (!res || typeof res.text !== 'function') return '';
    const t = await res.text();
    return String(t || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  } catch {
    return '';
  }
}

/** GET {base}/health (8s timeout); resolves to the parsed JSON, throws on failure. */
export async function backendHealth(backendUrl) {
  const base = normalizeBackendUrl(backendUrl);
  let res;
  try {
    res = await fetchWithTimeout(base + '/health', { method: 'GET', headers: { Accept: 'application/json' } }, 8000);
  } catch (e) {
    throw new Error('Backend connection failed: ' + errMessage(e));
  }
  if (!res || !res.ok) {
    throw new Error('Backend ' + (res ? res.status : 'unknown') + ': ' + (await readJsonSnippet(res)));
  }
  try {
    return await res.json();
  } catch (e) {
    throw new Error('Backend returned invalid JSON: ' + errMessage(e));
  }
}

/** POST /build {code}; resolves to the mesh object, throws Error(server error) on failure. */
export async function backendBuild({ code, backendUrl } = {}) {
  const base = normalizeBackendUrl(backendUrl);
  let res;
  try {
    res = await fetchWithTimeout(base + '/build', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: String(code ?? '') }),
    }, 180000);
  } catch (e) {
    throw new Error('Backend build request failed: ' + errMessage(e));
  }
  let data = null;
  try { data = res && typeof res.json === 'function' ? await res.json() : null; } catch { data = null; }
  if (!res || !res.ok || !data || data.ok !== true || !data.mesh) {
    const msg = (data && (data.error || data.message)) || ('HTTP ' + (res ? res.status : 'unknown'));
    throw new Error(String(msg || 'Backend build failed'));
  }
  return data.mesh;
}

/** POST /export {code, format}; resolves to the binary Blob, throws on JSON error replies. */
export async function backendExport({ code, format, backendUrl } = {}) {
  const base = normalizeBackendUrl(backendUrl);
  let res;
  try {
    res = await fetchWithTimeout(base + '/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: String(code ?? ''), format: String(format || 'step') }),
    }, 180000);
  } catch (e) {
    throw new Error('Backend export request failed: ' + errMessage(e));
  }
  if (!res) throw new Error('Backend export failed: no response');
  const ct = (res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || '';
  if (ct.includes('application/json') || ct.includes('text/json')) {
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (data && data.ok === false) throw new Error(String(data.error || 'Backend export failed'));
    if (!res.ok) throw new Error('Backend export failed: HTTP ' + res.status);
    // JSON success without binary payload is not per-contract; surface it as an error.
    throw new Error('Backend export returned JSON instead of a file');
  }
  if (!res.ok) {
    throw new Error('Backend export failed: HTTP ' + res.status + ': ' + (await readJsonSnippet(res)));
  }
  return res.blob();
}

/** POST /generate {prompt, llm|null}; resolves {code, mesh, source}, throws Error(server error). */
export async function backendGenerate({ prompt, llm, backendUrl } = {}) {
  const base = normalizeBackendUrl(backendUrl);
  let res;
  try {
    res = await fetchWithTimeout(base + '/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: String(prompt ?? ''), llm: llm || null }),
    }, 180000);
  } catch (e) {
    throw new Error('Backend generate request failed: ' + errMessage(e));
  }
  let data = null;
  try { data = res && typeof res.json === 'function' ? await res.json() : null; } catch { data = null; }
  if (!res || !res.ok || !data || data.ok !== true) {
    throw new Error(String((data && (data.error || data.message)) || ('HTTP ' + (res ? res.status : 'unknown'))));
  }
  return { code: data.code, mesh: data.mesh, source: data.source || 'llm' };
}
