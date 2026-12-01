// Project Reference vector client, cache and keyword-only fallback (SCOPE-162 / SPEC-162 FR-008, FR-005).
//
// Two vector sources, chosen by `ref.vectors` in `.wxai/project.json`:
//
//   hosted      (default) the embed-only hosted MCP tool `project.embed_reference` (T010):
//               Gemini `gemini-embedding-001`, 768 dimensions, at most 64 items of 8 KB a call
//   selfhosted  a local Ollama server (`ref.ollamaUrl`, default http://127.0.0.1:11434;
//               `ref.ollamaModel`, default nomic-embed-text); nothing goes to the hosted tool
//   off         no vectors at all
//
// Vectors are cached in `.wxai/ref-index/vectors.json` keyed by each entry's content hash and
// stored as int8, so an unchanged entry is never embedded twice and a rebuild with no changes
// makes no call. A cache made by another model is discarded. Every item is scrubbed first (T009).
//
// Whenever vectors cannot be had (off by setting, not opted in, offline, over the daily quota,
// refused) the answer is keyword-only and health carries one line naming the reason.
//
// Transports are injected, so tests never reach a real service.
//
// Plain .mjs, node built-ins only: the kit ships without node_modules.

import { mcpCall, mcpConnection, projectIdFor } from '../../impact/lib/agreement.mjs';
import { contentHash, decodeVector, dequantizeInt8, encodeVector, loadQueryVectors, loadVectors, saveQueryVectors, saveVectors, writeHealth } from './store.mjs';
import { hostedSendAllowed, ITEM_MAX_BYTES, refSettings, scrubItems, scrubText } from './scrub.mjs';

// [SCOPE 162 / T011] BEGIN — Embed contract shared with the hosted tool (T010 must match)
/** Hosted tool name (spec-time ruling 1). */
export const EMBED_TOOL = 'project.embed_reference';
/** Items per call and bytes per item (spec-time ruling 2). */
export const EMBED_BATCH_MAX = 64;
export const EMBED_ITEM_MAX_BYTES = ITEM_MAX_BYTES;
/** Model and width of the hosted vectors (spec-time ruling 7). */
export const EMBED_MODEL = 'gemini-embedding-001';
export const EMBED_DIMS = 768;
/** Calls per project per day the hosted tool allows (spec-time ruling 3). */
export const EMBED_DAILY_QUOTA = 600;
/**
 * The fixed code the hosted tool puts in its quota refusal; the client matches on it.
 * T010 refuses with the text `${EMBED_QUOTA_CODE}: ${EMBED_QUOTA_MESSAGE}`.
 */
export const EMBED_QUOTA_CODE = 'EMBED_QUOTA_EXCEEDED';
export const EMBED_QUOTA_MESSAGE = 'daily embed quota reached for this project';

/**
 * The contract:
 *   arguments  { items: [{ id: string, text: string }] }   1..64 items, text <= 8 KB each
 *   result     { model: string, dims: number, vectors: [{ id: string, vector: number[] }] }
 * `id` is opaque to the tool (the client sends each entry's content hash) and is echoed back.
 */
export function embedArgs(items) {
  return { items: items.map((i) => ({ id: String(i.id), text: String(i.text) })) };
}

export const OLLAMA_DEFAULT_URL = 'http://127.0.0.1:11434';
export const OLLAMA_DEFAULT_MODEL = 'nomic-embed-text';
// [SCOPE 162 / T011] END

// [SCOPE 162 / T023] BEGIN — Where vectors may be sent: loopback only for Ollama, https for hosted
/** True when `url` parses and its host is this machine: localhost, 127.0.0.0/8 or ::1. */
export function isLoopbackUrl(url) {
  let host;
  try {
    host = new URL(String(url)).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  return host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** '' when self-hosted vectors may go to `url`, else the health reason why not. */
export function ollamaUrlProblem(url) {
  if (isLoopbackUrl(url)) return '';
  let host = '';
  try {
    host = new URL(String(url)).host;
  } catch {
    return 'ref.ollamaUrl is not a valid URL; self-hosted vectors stay on this machine';
  }
  return `ref.ollamaUrl ${host} is not this machine; self-hosted vectors stay on localhost`;
}

/**
 * '' when the hosted embed call may go to `url`, else the reason. A hosted URL other than this
 * machine must be https: the call carries the project token and the scrubbed text. Checked here
 * only, so the Change Impact engine's other callers of mcpConnection keep their behavior.
 */
export function hostedUrlProblem(url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return 'the wxKanban MCP URL is not a valid URL';
  }
  if (parsed.protocol === 'https:') return '';
  if (parsed.protocol === 'http:' && isLoopbackUrl(url)) return '';
  return `the wxKanban MCP URL ${parsed.host} is not https; nothing is sent`;
}
// [SCOPE 162 / T023] END

// [SCOPE 162 / T011] BEGIN — Transports: hosted MCP tool and local Ollama
// MODIFIED-BY: [SCOPE 162 / T023] — hosted refuses a non-https URL off this machine; Ollama refuses a non-loopback URL
/**
 * A hosted transport: (items) => Promise<{ model, dims, vectors }>. `call` defaults to the
 * Change Impact engine's `mcpCall` over `mcpConnection(root)`; tests inject a fake.
 */
export function hostedTransport({ root, conn, call = mcpCall, timeoutMs = 20000 } = {}) {
  return async (items) => {
    const connection = conn === undefined ? mcpConnection(root) : conn;
    if (!connection) throw Object.assign(new Error('no wxKanban token configured'), { refReason: 'no wxKanban token configured' });
    // WXKANBAN_MCP_URL or a kit mcpBaseUrl can name a plain-http host: refuse before any send.
    const problem = hostedUrlProblem(connection.url);
    if (problem) throw Object.assign(new Error(problem), { refReason: problem });
    const res = await call(connection, EMBED_TOOL, embedArgs(items), { timeoutMs });
    return parseEmbedResult(res, items);
  };
}

/** Check a hosted result against the contract and line its vectors up with `items`. */
export function parseEmbedResult(res, items) {
  if (!res || typeof res !== 'object' || !Array.isArray(res.vectors)) throw new Error(`${EMBED_TOOL}: malformed result`);
  const byId = new Map(res.vectors.map((v) => [String(v?.id), v?.vector]));
  const vectors = items.map((i) => byId.get(String(i.id)));
  if (vectors.some((v) => !Array.isArray(v))) throw new Error(`${EMBED_TOOL}: result is missing vectors`);
  const dims = Number(res.dims) || vectors[0]?.length || 0;
  if (vectors.some((v) => v.length !== dims)) throw new Error(`${EMBED_TOOL}: vectors are not ${dims} wide`);
  return { model: String(res.model ?? EMBED_MODEL), dims, vectors };
}

/**
 * A local Ollama transport: POST `${url}/api/embed` with { model, input } and read
 * { embeddings }. `fetchImpl` is injectable; tests point it at a fake local server.
 */
export function ollamaTransport({ url = OLLAMA_DEFAULT_URL, model = OLLAMA_DEFAULT_MODEL, fetchImpl = fetch, timeoutMs = 20000 } = {}) {
  return async (items) => {
    const problem = ollamaUrlProblem(url);
    if (problem) throw Object.assign(new Error(problem), { refReason: problem });
    const res = await fetchImpl(`${String(url).replace(/\x2f+$/, '')}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: items.map((i) => String(i.text)) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw Object.assign(new Error(`ollama HTTP ${res.status}`), { status: res.status });
    const json = await res.json();
    const vectors = json?.embeddings;
    if (!Array.isArray(vectors) || vectors.length !== items.length || vectors.some((v) => !Array.isArray(v))) throw new Error('ollama: malformed result');
    const dims = vectors[0]?.length ?? 0;
    if (vectors.some((v) => v.length !== dims)) throw new Error('ollama: vectors differ in width');
    return { model: `ollama:${model}`, dims, vectors };
  };
}
// [SCOPE 162 / T011] END

// [SCOPE 162 / T011] BEGIN — Why a call failed, as the reason health names
const OFFLINE_RE = /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|network|timed? ?out|aborted/i;

/** 'over quota' | 'offline' | 'refused' | 'error', from a transport failure. */
export function failureKind(err) {
  const text = `${err?.name ?? ''} ${err?.message ?? ''} ${err?.cause?.code ?? ''} ${err?.cause?.message ?? ''}`;
  if (text.includes(EMBED_QUOTA_CODE)) return 'over quota';
  if (err?.refReason) return 'refused';
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError' || OFFLINE_RE.test(text) || /HTTP 5\d\d/.test(text)) return 'offline';
  if (err?.permanent) return 'refused';
  return 'error';
}

/** The health reason for a failure: names the kind, plus the cause when it helps. */
export function failureReason(err) {
  const kind = failureKind(err);
  if (kind === 'over quota') return `over the daily embed quota (${EMBED_DAILY_QUOTA} calls)`;
  if (kind === 'offline') return 'vector service offline';
  if (err?.refReason) return err.refReason;
  return `${kind}: ${String(err?.message ?? err).slice(0, 160)}`;
}
// [SCOPE 162 / T011] END

// [SCOPE 162 / T011] BEGIN — Pick the vector source for a project
// MODIFIED-BY: [SCOPE 162 / T023] — a non-loopback ref.ollamaUrl disables the source: keyword-only, one health line
/**
 * The vector source for the project at `root`:
 *   { kind: 'hosted' | 'selfhosted' | 'off', enabled, reason, model, transport }
 * `enabled` false means keyword-only, and `reason` is the health line's reason.
 * `transports` overrides the real ones ({ hosted, selfhosted }); tests always pass fakes.
 */
export function vectorSource(root, { settings = refSettings(root), projectId, transports = {} } = {}) {
  if (settings.vectors === 'off') return { kind: 'off', enabled: false, reason: 'off by .wxai/project.json ref.vectors', model: null, transport: null };
  if (settings.vectors === 'selfhosted') {
    const problem = ollamaUrlProblem(settings.ollamaUrl ?? OLLAMA_DEFAULT_URL);
    if (problem) return { kind: 'selfhosted', enabled: false, reason: problem, model: `ollama:${settings.ollamaModel ?? OLLAMA_DEFAULT_MODEL}`, transport: null };
    const transport = transports.selfhosted ?? ollamaTransport({ url: settings.ollamaUrl, model: settings.ollamaModel });
    return { kind: 'selfhosted', enabled: true, reason: '', model: `ollama:${settings.ollamaModel ?? OLLAMA_DEFAULT_MODEL}`, transport };
  }
  const allowed = hostedSendAllowed(root, { settings, projectId: projectId === undefined ? projectIdFor(root) : projectId });
  if (!allowed.allowed) return { kind: 'hosted', enabled: false, reason: allowed.reason, model: EMBED_MODEL, transport: null };
  return { kind: 'hosted', enabled: true, reason: '', model: EMBED_MODEL, transport: transports.hosted ?? hostedTransport({ root }) };
}
// [SCOPE 162 / T011] END

// [SCOPE 162 / T027] BEGIN — First-index pacing: spacing and retry for the hosted source (FR-020)
/** The hosted tool's answer when the provider (Gemini) refused, e.g. its per-minute limit. */
export const EMBED_PROVIDER_CODE = 'EMBED_PROVIDER_FAILED';
/** `ref --rebuild` pace for the hosted source: calls a minute, wait before a retry, retries in a row. */
export const REBUILD_PACE = Object.freeze({ perMinute: 40, retryWaitMs: 65_000, retries: 3 });

/** True when a transport failure is the provider's own refusal, the one a wait can cure. */
export function isProviderBusy(err) {
  return `${err?.message ?? ''} ${err?.refReason ?? ''} ${err?.cause?.message ?? ''}`.includes(EMBED_PROVIDER_CODE);
}

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
// [SCOPE 162 / T027] END

// [SCOPE 162 / T011] BEGIN — Embed what the cache lacks
// MODIFIED-BY: [SCOPE 162 / T021] — `prune`: an incomplete or corrupt index never prunes the cached vectors
// MODIFIED-BY: [SCOPE 162 / T027] — optional `pace` { perMinute, retryWaitMs, retries, sleep, now, onProgress }: spaced calls, retry on EMBED_PROVIDER_FAILED
/**
 * Bring the vector cache in line with `entries`:
 *   - a cache made by another model is discarded
 *   - vectors for hashes no entry has any more are pruned, only when `prune` is true (the
 *     caller says the index is whole) and `entries` is not empty: a corrupt, half-written or
 *     part-refreshed index must not throw away vectors that cost calls to make
 *   - entries whose hash is not cached are scrubbed and embedded, at most 64 a call and
 *     `maxCalls` calls; an item the scrub keeps back stays keyword-only
 * Stops at the first failure and keeps what was embedded. Writes the vector state to health.
 * With `pace` (`ref --rebuild`, hosted source only), call starts are at least 60 s / perMinute
 * apart, and an EMBED_PROVIDER_FAILED answer is retried after retryWaitMs, at most `retries` in a
 * row; `onProgress({ calls, embedded, total, minutesLeft })` follows each call. No item text in it.
 * Returns { state: 'available' | 'keyword-only', reason, source, model, calls, embedded,
 *           pending, kept, pruned, cached, retried }.
 */
export async function embedPending(root, entries, { source = vectorSource(root), maxCalls = Infinity, batchMax = EMBED_BATCH_MAX, prune = true, pace = null } = {}) {
  const cache = loadVectors(root);
  const result = { state: 'keyword-only', reason: source.reason, source: source.kind, model: cache.model, calls: 0, embedded: 0, pending: 0, kept: 0, pruned: 0, cached: 0 };
  if (!source.enabled) {
    writeHealth(root, { vectors: { state: 'keyword-only', reason: source.reason, source: source.kind } });
    return result;
  }

  const live = new Set(entries.map((e) => e.hash));
  let vectors = cache.vectors;
  if (cache.model && source.model && cache.model !== source.model) {
    // Made by another model: not comparable, so every entry is embedded again.
    result.pruned = Object.keys(vectors).length;
    vectors = {};
    cache.model = null;
  }
  if (prune && entries.length) for (const h of Object.keys(vectors)) {
    if (!live.has(h)) {
      delete vectors[h];
      result.pruned++;
    }
  }
  const seen = new Set();
  const missing = [];
  for (const e of entries) {
    if (vectors[e.hash] || seen.has(e.hash)) continue;
    seen.add(e.hash);
    missing.push(e);
  }
  const { items, kept } = scrubItems(missing);
  result.kept = kept.length;

  let model = cache.model ?? null;
  let dims = cache.dims;
  let failure = null;
  let i = 0;
  const paced = pace && source.kind === 'hosted' ? pace : null;
  const sleep = paced?.sleep ?? realSleep;
  const now = paced?.now ?? Date.now;
  const gapMs = paced ? 60_000 / Math.max(1, paced.perMinute ?? REBUILD_PACE.perMinute) : 0;
  let lastStart = -Infinity;
  let busyInRow = 0;
  result.retried = 0;
  while (i < items.length && result.calls < maxCalls) {
    const batch = items.slice(i, i + batchMax);
    let out;
    if (paced) {
      const wait = lastStart + gapMs - now();
      if (wait > 0) await sleep(wait);
      lastStart = now();
    }
    try {
      out = await source.transport(batch.map((it) => ({ id: it.hash, text: it.text })));
    } catch (err) {
      if (paced && isProviderBusy(err) && busyInRow < (paced.retries ?? REBUILD_PACE.retries)) {
        busyInRow++;
        result.retried++;
        await sleep(paced.retryWaitMs ?? REBUILD_PACE.retryWaitMs);
        continue;
      }
      failure = err;
      break;
    }
    busyInRow = 0;
    result.calls++;
    if (model && out.model !== model) {
      // The source now answers with another model: the old vectors are not comparable.
      vectors = {};
      result.embedded = 0;
    }
    model = out.model;
    dims = out.dims;
    batch.forEach((it, k) => {
      vectors[it.hash] = encodeVector(out.vectors[k]);
    });
    result.embedded += batch.length;
    i += batch.length;
    if (paced?.onProgress) {
      const callsLeft = Math.ceil((items.length - i) / batchMax);
      paced.onProgress({ calls: result.calls, embedded: result.embedded, total: items.length, minutesLeft: Math.ceil((callsLeft * gapMs) / 60_000) });
    }
  }
  result.pending = items.length - i;
  result.model = model;
  result.cached = Object.keys(vectors).length;
  if (result.embedded || result.pruned || model !== cache.model) saveVectors(root, { dims, vectors, model });

  if (failure) {
    result.reason = failureReason(failure);
    result.state = 'keyword-only';
  } else {
    result.state = result.cached ? 'available' : 'keyword-only';
    result.reason = result.cached ? '' : 'no vectors yet';
  }
  writeHealth(root, { vectors: { state: result.state, reason: result.reason, source: source.kind, model, count: result.cached, pending: result.pending } });
  return result;
}

/**
 * Load the cache into memory for search: Map(hash -> Float32Array). A cache made by another
 * model than `model` (when given) loads empty.
 */
export function loadVectorMap(root, { model } = {}) {
  const cache = loadVectors(root);
  const map = new Map();
  if (model && cache.model && cache.model !== model) return map;
  for (const [h, stored] of Object.entries(cache.vectors)) map.set(h, dequantizeInt8(decodeVector(stored)));
  return map;
}
// [SCOPE 162 / T011] END

// [SCOPE 162 / T011] BEGIN — Embed a query
// MODIFIED-BY: [SCOPE 162 / T022] — query vectors cached by content hash under .wxai/ref-index/; 8 KB cap in UTF-8 bytes
/**
 * The vector for a query, or { vector: null, reason } when it cannot be had. The query is
 * scrubbed like any outgoing item and cut to 8 KB of UTF-8 bytes before it is sent.
 * With `root`, query vectors are cached (int8, bounded) in `.wxai/ref-index/queries.json`, keyed
 * by the hash of the source model and the sent text, so a repeated query makes no call.
 * Returns { vector, model, reason, cached }.
 */
export async function embedQuery(text, { source, root, now = Date.now } = {}) {
  if (!source?.enabled) return { vector: null, reason: source?.reason ?? 'no vector source' };
  const clean = truncateUtf8(scrubText(text).text, EMBED_ITEM_MAX_BYTES);
  if (!clean.trim()) return { vector: null, reason: 'empty query' };
  const key = contentHash(`${source.kind ?? ''}\n${source.model ?? ''}\n${clean}`);
  let cache = null;
  if (root) {
    try {
      cache = loadQueryVectors(root);
      const hit = cache.queries[key];
      if (hit && typeof hit.q === 'string') {
        hit.t = now();
        try {
          saveQueryVectors(root, cache.queries);
        } catch {
          // the recency stamp is best effort
        }
        return { vector: dequantizeInt8(decodeVector(hit)), model: hit.model ?? source.model ?? null, reason: '', cached: true };
      }
    } catch {
      cache = null;
    }
  }
  try {
    const out = await source.transport([{ id: 'query', text: clean }]);
    const vector = Float32Array.from(out.vectors[0]);
    if (root) {
      try {
        const queries = cache?.queries ?? {};
        queries[key] = { ...encodeVector(vector), model: out.model, t: now() };
        saveQueryVectors(root, queries);
      } catch {
        // a cache that cannot be written only costs a call next time
      }
    }
    return { vector, model: out.model, reason: '', cached: false };
  } catch (err) {
    return { vector: null, reason: failureReason(err) };
  }
}

/** `text` cut to at most `maxBytes` of UTF-8, never splitting a character. */
export function truncateUtf8(text, maxBytes) {
  const s = String(text ?? '');
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return s;
  let end = Math.max(0, maxBytes);
  // Step back off continuation bytes (10xxxxxx) so the cut lands on a character boundary.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

/** The one health line of a keyword-only answer, or '' when vectors were used. */
export function healthLine({ state, reason }) {
  return state === 'available' ? '' : `keyword-only: ${reason || 'no vectors'}`;
}
// [SCOPE 162 / T011] END
