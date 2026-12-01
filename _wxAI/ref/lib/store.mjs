// Project Reference index store (SCOPE-162 / SPEC-162 FR-001).
//
// One local index per project, in `.wxai/ref-index/`:
//
//   .gitignore     `*` — the folder ignores itself, so no project ever commits it
//   entries.json   { version, files: { <repo-relative path>: { m, s, h, source, entries[] } } }
//                  m + s = mtime and size (the same staleness key the facts cache uses),
//                  h = sha256 of the file, source = 'code' | 'doc'
//   vectors.json   { version, dims, vectors: { <entry content hash>: { q, k } } }
//                  q = base64 of an Int8Array, k = its scale; keyed by content hash so an
//                  unchanged entry is never embedded twice (FR-008)
//   health.json    { version, builtAt, refreshedAt, files, entries, vectors, behind }
//
// Code facts are NOT copied here: they are read from the SCOPE-137 facts cache
// (`.wxai/impact-index/facts.json`), read-only. This module never writes that file and
// creates no second facts file.
//
// Plain .mjs with no dependency: the kit ships without node_modules.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { factsCachePath } from '../../impact/lib/facts.mjs';
import { atomicWriteFile } from './atomic.mjs'; // [SCOPE 162 / T021] unique temp name, retried rename

// [SCOPE 162 / T002] BEGIN — Index store: version, location and on-disk layout
// MODIFIED-BY: [SCOPE 162 / T022] — queries.json, the bounded query-vector cache
/** Bump when the entry shape changes, so a stale index is rebuilt rather than misread. */
export const REF_INDEX_VERSION = 1;

/** Repo-relative folder of the index. Git-ignored and excluded from every kit packer. */
export const REF_INDEX_REL = '.wxai/ref-index';

export const REF_FILES = Object.freeze({
  gitignore: '.gitignore',
  entries: 'entries.json',
  vectors: 'vectors.json',
  queries: 'queries.json',
  health: 'health.json',
});

export function refIndexDir(root) {
  return join(root, '.wxai', 'ref-index');
}

export function refIndexFile(root, name) {
  return join(refIndexDir(root), REF_FILES[name] ?? name);
}
// [SCOPE 162 / T002] END

// [SCOPE 162 / T002] BEGIN — Create the index folder, self-ignored
/**
 * Create `.wxai/ref-index/` when missing and make it ignore itself. The project .gitignore
 * also lists the folder; the inner `*` keeps a consumer that never ran the kit installer safe.
 */
export function ensureIndexDir(root) {
  const dir = refIndexDir(root);
  mkdirSync(dir, { recursive: true });
  const ignore = join(dir, REF_FILES.gitignore);
  if (!existsSync(ignore)) writeFileSync(ignore, '# Project Reference index (SCOPE-162): per-developer, never commit\n*\n');
  return dir;
}
// [SCOPE 162 / T002] END

// [SCOPE 162 / T002] BEGIN — Content hash
/** sha256 hex of a string. Used for file hashes and for the vector-cache key of each entry. */
export function contentHash(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}
// [SCOPE 162 / T002] END

// [SCOPE 162 / T002] BEGIN — Entry shape: constants
export const ENTRY_TYPES = Object.freeze(['code', 'doc']);
export const LABELS = Object.freeze(['Confirmed', 'Likely']);
export const EDGE_KINDS = Object.freeze(['calls', 'extends', 'implements']);
/** A doc entry is a heading section, one numbered brainstorm-record row, or one ledger decision. */
export const DOC_UNITS = Object.freeze(['section', 'row', 'ledger']);
/** Shown for a code entry outside every fence (FR-004). */
export const UNFENCED = 'unfenced';
// [SCOPE 162 / T002] END

// [SCOPE 162 / T002] BEGIN — Entry shape: the text an entry is embedded and hashed by
/**
 * The text that represents an entry for keyword and vector search, and whose hash keys the
 * vector cache. A code entry is its symbol record only (kind, name, signature line, path,
 * fence links): never a function body (FR-010). A doc entry is its chunk text.
 */
export function entryText(entry) {
  if (entry.type === 'code') {
    const fences = entry.fences?.length ? entry.fences.join(' ') : UNFENCED;
    return [`${entry.kind} ${entry.name}`, entry.signature ?? '', entry.path, fences].join('\n');
  }
  return entry.heading ? `${entry.heading}\n${entry.text ?? ''}` : String(entry.text ?? '');
}
// [SCOPE 162 / T002] END

// [SCOPE 162 / T002] BEGIN — Entry shape: code symbol record
/**
 * A code symbol record: { type:'code', id, path, line, name, kind, signature, label,
 * fences[], edges[], hash }. `edges` = [{ to, kind: calls|extends|implements, label }].
 * `fences` holds the enclosing `[SCOPE NNN / Tnnn]` labels (FR-004); empty means unfenced.
 */
export function makeCodeEntry({ path, line, name, kind, signature = '', label = 'Likely', fences = [], edges = [] }) {
  const entry = {
    type: 'code',
    id: `code:${path}:${line}:${name}`,
    path,
    line,
    name,
    kind,
    signature: String(signature).split(/\r?\n/)[0].trim(),
    label,
    fences: [...fences],
    edges: edges.map((e) => ({ to: e.to, kind: e.kind, label: e.label ?? 'Likely' })),
  };
  entry.hash = contentHash(entryText(entry));
  return entry;
}
// [SCOPE 162 / T002] END

// [SCOPE 162 / T002] BEGIN — Entry shape: doc chunk
/**
 * A doc chunk: { type:'doc', id, path, line, endLine, unit, heading, cite, text, label, hash }.
 * `cite` is what a hit prints: `path:line`, a ledger ID (`D-0240`) or a brainstorm row
 * (`docs/brainstorms/x.md row 6`). Doc text is quoted, so its label is Confirmed.
 */
export function makeDocEntry({ path, line, endLine = line, unit = 'section', heading = '', cite, text, label = 'Confirmed' }) {
  const entry = {
    type: 'doc',
    id: `doc:${path}:${line}:${unit}`,
    path,
    line,
    endLine,
    unit,
    heading,
    cite: cite ?? `${path}:${line}`,
    text: String(text ?? ''),
    label,
  };
  entry.hash = contentHash(entryText(entry));
  return entry;
}
// [SCOPE 162 / T002] END

// [SCOPE 162 / T002] BEGIN — Entry shape: validation
/** Problems with one entry, as strings. [] means the entry is well formed. */
export function validateEntry(e) {
  const errs = [];
  if (!e || typeof e !== 'object') return ['not an object'];
  if (!ENTRY_TYPES.includes(e.type)) errs.push(`type must be one of ${ENTRY_TYPES.join(', ')}`);
  if (typeof e.path !== 'string' || !e.path) errs.push('path is required');
  if (!Number.isInteger(e.line) || e.line < 1) errs.push('line must be a positive integer');
  if (!LABELS.includes(e.label)) errs.push(`label must be one of ${LABELS.join(', ')}`);
  if (typeof e.hash !== 'string' || !/^[0-9a-f]{64}$/.test(e.hash)) errs.push('hash must be a sha256 hex');
  if (e.type === 'code') {
    if (typeof e.name !== 'string' || !e.name) errs.push('code entry needs a name');
    if (typeof e.kind !== 'string' || !e.kind) errs.push('code entry needs a kind');
    if (!Array.isArray(e.fences)) errs.push('fences must be a list');
    if (!Array.isArray(e.edges)) errs.push('edges must be a list');
    else for (const g of e.edges) if (!EDGE_KINDS.includes(g?.kind) || !LABELS.includes(g?.label)) errs.push(`bad edge ${JSON.stringify(g)}`);
    if ('body' in e || 'source' in e) errs.push('a code entry never carries a body or source');
  }
  if (e.type === 'doc') {
    if (!DOC_UNITS.includes(e.unit)) errs.push(`unit must be one of ${DOC_UNITS.join(', ')}`);
    if (typeof e.cite !== 'string' || !e.cite) errs.push('doc entry needs a citation');
    if (typeof e.text !== 'string') errs.push('doc entry needs text');
  }
  return errs;
}
// [SCOPE 162 / T002] END

// [SCOPE 162 / T002] BEGIN — Read and write JSON atomically
// MODIFIED-BY: [SCOPE 162 / T021] — a unique temp name per write and a rename that survives Windows EPERM/ENOENT (atomic.mjs)
function readJsonFile(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Write through a temp file of its own and rename, so a killed run never leaves half an index. */
function writeJsonFile(file, value) {
  atomicWriteFile(file, JSON.stringify(value));
}
// [SCOPE 162 / T002] END

// [SCOPE 162 / T002] BEGIN — Entries: load and save
// MODIFIED-BY: [SCOPE 162 / T021] — loadEntriesChecked tells a corrupt entries.json from a missing one
/**
 * The index entries and how they loaded: { index: { version, files }, status }, where status is
 * 'ok', 'missing', 'old' (another index version) or 'corrupt' (the file is there but does not
 * parse or has the wrong shape, e.g. half-written). Anything but 'ok' loads empty.
 */
export function loadEntriesChecked(root) {
  const file = refIndexFile(root, 'entries');
  const empty = { version: REF_INDEX_VERSION, files: {} };
  if (!existsSync(file)) return { index: empty, status: 'missing' };
  const parsed = readJsonFile(file);
  if (!parsed || typeof parsed !== 'object') return { index: empty, status: 'corrupt' };
  if (parsed.version !== REF_INDEX_VERSION) return { index: empty, status: 'old' };
  if (!parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) return { index: empty, status: 'corrupt' };
  return { index: parsed, status: 'ok' };
}

/** The index entries: { version, files }. A missing, unreadable or old-version index loads empty. */
export function loadEntries(root) {
  return loadEntriesChecked(root).index;
}

/** files: { <path>: { m, s, h, source, entries[] } } */
export function saveEntries(root, files) {
  ensureIndexDir(root);
  writeJsonFile(refIndexFile(root, 'entries'), { version: REF_INDEX_VERSION, files });
}

/** Every entry in the index, flattened. */
export function allEntries(index) {
  const out = [];
  for (const rec of Object.values(index.files ?? {})) for (const e of rec.entries ?? []) out.push(e);
  return out;
}

/** { files, entries, code, doc } counts, for `ref --rebuild` and health. */
export function indexCounts(index) {
  const counts = { files: 0, entries: 0, code: 0, doc: 0 };
  for (const rec of Object.values(index.files ?? {})) {
    counts.files++;
    for (const e of rec.entries ?? []) {
      counts.entries++;
      if (e.type === 'code') counts.code++;
      else counts.doc++;
    }
  }
  return counts;
}
// [SCOPE 162 / T002] END

// [SCOPE 162 / T002] BEGIN — Vectors: int8 quantization
/** Symmetric int8 quantization: { q: Int8Array, k: scale } with v ~= q * k. */
export function quantizeInt8(vector) {
  let max = 0;
  for (const v of vector) max = Math.max(max, Math.abs(v));
  const k = max > 0 ? max / 127 : 1;
  const q = new Int8Array(vector.length);
  for (let i = 0; i < vector.length; i++) q[i] = Math.max(-127, Math.min(127, Math.round(vector[i] / k)));
  return { q, k };
}

export function dequantizeInt8({ q, k }) {
  const out = new Float32Array(q.length);
  for (let i = 0; i < q.length; i++) out[i] = q[i] * k;
  return out;
}

/** On-disk form: { q: base64, k }. */
export function encodeVector(vector) {
  const { q, k } = quantizeInt8(vector);
  return { q: Buffer.from(q.buffer, q.byteOffset, q.byteLength).toString('base64'), k };
}

export function decodeVector(stored) {
  const buf = Buffer.from(stored.q, 'base64');
  return { q: new Int8Array(buf.buffer, buf.byteOffset, buf.byteLength), k: stored.k };
}
// [SCOPE 162 / T002] END

// [SCOPE 162 / T002] BEGIN — Vectors: cache load and save
// MODIFIED-BY: [SCOPE 162 / T011] — the cache records the embedding model, so a model change re-embeds (SPEC-162 FR-008)
/** The vector cache: { version, dims, model, vectors: { <content hash>: { q, k } } }. */
export function loadVectors(root) {
  const parsed = readJsonFile(refIndexFile(root, 'vectors'));
  if (parsed?.version === REF_INDEX_VERSION && parsed.vectors && typeof parsed.vectors === 'object') return { model: null, ...parsed };
  return { version: REF_INDEX_VERSION, dims: 0, model: null, vectors: {} };
}

export function saveVectors(root, { dims, vectors, model = null }) {
  ensureIndexDir(root);
  writeJsonFile(refIndexFile(root, 'vectors'), { version: REF_INDEX_VERSION, dims, model, vectors });
}
// [SCOPE 162 / T002] END

// [SCOPE 162 / T022] BEGIN — Query vectors: bounded cache load and save
/** Most query vectors kept; the oldest used are dropped first. */
export const QUERY_CACHE_MAX = 256;

/** The query-vector cache: { version, queries: { <hash of model + query>: { q, k, model, t } } }. */
export function loadQueryVectors(root) {
  const parsed = readJsonFile(refIndexFile(root, 'queries'));
  if (parsed?.version === REF_INDEX_VERSION && parsed.queries && typeof parsed.queries === 'object' && !Array.isArray(parsed.queries)) return parsed;
  return { version: REF_INDEX_VERSION, queries: {} };
}

/** Write the cache, keeping the `max` most recently used (highest `t`). */
export function saveQueryVectors(root, queries, { max = QUERY_CACHE_MAX } = {}) {
  const kept = Object.entries(queries)
    .sort((a, b) => (b[1]?.t ?? 0) - (a[1]?.t ?? 0))
    .slice(0, Math.max(0, max));
  ensureIndexDir(root);
  writeJsonFile(refIndexFile(root, 'queries'), { version: REF_INDEX_VERSION, queries: Object.fromEntries(kept) });
}
// [SCOPE 162 / T022] END

// [SCOPE 162 / T002] BEGIN — Health state
export const VECTOR_STATES = Object.freeze(['available', 'keyword-only']);

/** Health: when the index was built and refreshed, its counts, the vector state and the backlog. */
export function readHealth(root) {
  const parsed = readJsonFile(refIndexFile(root, 'health'));
  if (parsed?.version === REF_INDEX_VERSION) return parsed;
  return {
    version: REF_INDEX_VERSION,
    builtAt: null,
    refreshedAt: null,
    files: 0,
    entries: 0,
    vectors: { state: 'keyword-only', reason: 'not built' },
    behind: 0,
  };
}

/** Merge `patch` into the stored health and write it. Returns the new health. */
export function writeHealth(root, patch) {
  const next = { ...readHealth(root), ...patch, version: REF_INDEX_VERSION };
  ensureIndexDir(root);
  writeJsonFile(refIndexFile(root, 'health'), next);
  return next;
}
// [SCOPE 162 / T002] END

// [SCOPE 162 / T002] BEGIN — Clear the index for a rebuild
/**
 * Remove the entries and health so `ref --rebuild` starts from empty. The vector cache is kept
 * by default: it is keyed by content hash, so a rebuild with no changes embeds nothing (FR-008).
 */
export function clearIndex(root, { keepVectors = true } = {}) {
  for (const name of ['entries', 'health', ...(keepVectors ? [] : ['vectors'])]) {
    rmSync(refIndexFile(root, name), { force: true });
  }
}
// [SCOPE 162 / T002] END

// [SCOPE 162 / T002] BEGIN — Code facts from the SCOPE-137 facts cache (read-only)
/**
 * The per-file code facts the Change Impact engine already keeps, as Map(path -> facts).
 * Read-only: this never writes facts.json and keeps no copy, so there is one facts file.
 * A missing or unreadable cache gives an empty Map; `ref` then indexes code by its own reader.
 */
export function readCodeFacts(root) {
  const parsed = readJsonFile(factsCachePath(root));
  const facts = new Map();
  if (!parsed?.files || typeof parsed.files !== 'object') return facts;
  for (const [file, rec] of Object.entries(parsed.files)) {
    if (rec && typeof rec === 'object' && rec.f) facts.set(file, { m: rec.m, s: rec.s, f: rec.f });
  }
  return facts;
}
// [SCOPE 162 / T002] END
