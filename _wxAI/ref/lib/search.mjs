// Project Reference hybrid search and answer contract (SCOPE-162 / SPEC-162 FR-005, FR-006).
//
// One query, one ranked list:
//
//   keyword  BM25 over each entry's index text, always. Identifiers are split on camelCase and
//            snake_case and also kept whole; a code entry whose name is a query word gets a boost
//   vector   cosine similarity against the cached vectors, when a query vector could be had;
//            hits below a minimum similarity are dropped
//   merged   reciprocal rank fusion (k = 60) of the two lists
//
// Every hit cites `path:line`, a ledger ID or a brainstorm row, with a snippet and its
// Confirmed / Likely label. The answer is budgeted: at most top-k hits (ruling 5: 8) and at most
// the token cap (ruling 5: 1,500, estimated as characters / 4) over the whole rendered text.
// Exit 0 match, 3 ambiguous (the top two hits are both Likely and close), 4 no match.
// `--json` carries the same hits as the text.
//
// `ref()` is the one library function the CLI and the stdio MCP tool share: refresh, embed what
// the cache lacks (a few calls at most), embed the query, search.
//
// Plain .mjs, node built-ins only: the kit ships without node_modules.

import { allEntries, entryText, loadEntriesChecked, UNFENCED } from './store.mjs';
import { refreshIndex } from './refresh.mjs';
import { embedPending, embedQuery, healthLine, loadVectorMap, vectorSource } from './vectors.mjs';

// [SCOPE 162 / T008] BEGIN — Answer contract: budget, exit codes, ranking constants
/** Answer budget (spec-time ruling 5): at most 8 hits and 1,500 tokens. */
export const ANSWER_TOP_K = 8;
export const ANSWER_TOKEN_CAP = 1500;

/** Exit codes (FR-006). */
export const EXIT = Object.freeze({ match: 0, ambiguous: 3, none: 4 });

/** Reciprocal rank fusion constant. */
export const RRF_K = 60;
/** A vector hit below this cosine similarity is not a hit. Re-tuned on the T017 benchmark. */
export const MIN_SIMILARITY = 0.5;
/** Two Likely hits are ambiguous when the second scores at least this share of the first. */
export const AMBIGUOUS_RATIO = 0.9;
/** Score multiplier for a code entry whose name is a word of the query. */
export const EXACT_NAME_BOOST = 2;
/** Longest snippet, in characters. */
export const SNIPPET_MAX = 240;

const BM25_K1 = 1.2;
const BM25_B = 0.75;
/** Candidates each list contributes to the merge. */
const LIST_DEPTH = 50;

/** Rough token count of rendered text: characters / 4, rounded up. */
export function estimateTokens(text) {
  return Math.ceil(String(text ?? '').length / 4);
}
// [SCOPE 162 / T008] END

// [SCOPE 162 / T008] BEGIN — Tokenizer: words, camelCase and snake_case parts
const STOP = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'at', 'by', 'from', 'as', 'is', 'are', 'was',
  'be', 'do', 'does', 'how', 'what', 'which', 'who', 'when', 'where', 'why', 'it', 'its', 'this', 'that', 'we', 'i',
]);

function stem(w) {
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

/** The parts of one identifier: `refreshIndex` -> refresh, index; `ref_index` -> ref, index. */
function identifierParts(word) {
  return word
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[_$\s-]+/)
    .filter(Boolean);
}

/** Search tokens of `text`: each word whole (lower-cased), plus its identifier parts. */
export function tokenize(text) {
  const out = [];
  for (const word of String(text ?? '').match(/[A-Za-z0-9_$]+/g) ?? []) {
    const whole = word.toLowerCase();
    if (whole.length > 1 && !STOP.has(whole)) out.push(stem(whole));
    const parts = identifierParts(word);
    if (parts.length > 1) {
      for (const p of parts) {
        const t = p.toLowerCase();
        if (t.length > 1 && !STOP.has(t)) out.push(stem(t));
      }
    }
  }
  return out;
}

/** The query's whole words, lower-cased: what an exact-name match compares against. */
function queryWords(query) {
  return new Set((String(query ?? '').match(/[A-Za-z0-9_$.]+/g) ?? []).flatMap((w) => [w.toLowerCase(), w.toLowerCase().split('.').pop()]));
}
// [SCOPE 162 / T008] END

// [SCOPE 162 / T008] BEGIN — Keyword list: BM25 with an exact-name boost
/** [{ entry, score }] by BM25 over each entry's index text, best first, score > 0 only. */
export function keywordRank(entries, query) {
  const q = [...new Set(tokenize(query))];
  if (!q.length || !entries.length) return [];
  const docs = entries.map((e) => tokenize(entryText(e)));
  const avg = docs.reduce((n, d) => n + d.length, 0) / docs.length || 1;
  const df = new Map();
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1);
  const words = queryWords(query);
  const out = [];
  entries.forEach((entry, i) => {
    const d = docs[i];
    const tf = new Map();
    for (const t of d) tf.set(t, (tf.get(t) ?? 0) + 1);
    let score = 0;
    for (const t of q) {
      const f = tf.get(t);
      if (!f) continue;
      const n = df.get(t) ?? 0;
      const idf = Math.log(1 + (entries.length - n + 0.5) / (n + 0.5));
      score += (idf * f * (BM25_K1 + 1)) / (f + BM25_K1 * (1 - BM25_B + (BM25_B * d.length) / avg));
    }
    if (score <= 0) return;
    if (entry.type === 'code' && entry.name) {
      const name = String(entry.name).toLowerCase();
      if (words.has(name) || words.has(name.split('.').pop())) score *= EXACT_NAME_BOOST;
    }
    out.push({ entry, score });
  });
  return out.sort((a, b) => b.score - a.score);
}
// [SCOPE 162 / T008] END

// [SCOPE 162 / T008] BEGIN — Vector list: cosine similarity over the cache
function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** [{ entry, score }] by cosine similarity to `queryVector`, best first, at or above `min`. */
export function vectorRank(entries, queryVector, vectorMap, { min = MIN_SIMILARITY } = {}) {
  if (!queryVector || !vectorMap?.size) return [];
  const out = [];
  for (const entry of entries) {
    const v = vectorMap.get(entry.hash);
    if (!v) continue;
    const score = cosine(queryVector, v);
    if (score >= min) out.push({ entry, score });
  }
  return out.sort((a, b) => b.score - a.score);
}
// [SCOPE 162 / T008] END

// [SCOPE 162 / T008] BEGIN — Merge: reciprocal rank fusion
/** One list of { entry, score, keyword, similarity } from the two ranked lists, best first. */
export function mergeRanks(keyword, vector, { k = RRF_K, depth = LIST_DEPTH } = {}) {
  const byId = new Map();
  const add = (list, field) => {
    list.slice(0, depth).forEach(({ entry, score }, rank) => {
      const row = byId.get(entry.id) ?? { entry, score: 0, keyword: null, similarity: null };
      row.score += 1 / (k + rank + 1);
      row[field] = score;
      byId.set(entry.id, row);
    });
  };
  add(keyword, 'keyword');
  add(vector, 'similarity');
  return [...byId.values()].sort((a, b) => b.score - a.score || (b.keyword ?? 0) - (a.keyword ?? 0) || (b.similarity ?? 0) - (a.similarity ?? 0));
}

/**
 * Ambiguous: the top two are both Likely and close. Close = the same name, or the second's
 * keyword (else similarity) score is at least AMBIGUOUS_RATIO of the first's.
 */
export function isAmbiguous(ranked) {
  const [a, b] = ranked;
  if (!a || !b || a.entry.label !== 'Likely' || b.entry.label !== 'Likely') return false;
  if (a.entry.name && b.entry.name && String(a.entry.name).toLowerCase() === String(b.entry.name).toLowerCase()) return true;
  const field = a.keyword !== null && b.keyword !== null ? 'keyword' : a.similarity !== null && b.similarity !== null ? 'similarity' : null;
  return field !== null && a[field] > 0 && b[field] >= AMBIGUOUS_RATIO * a[field];
}
// [SCOPE 162 / T008] END

// [SCOPE 162 / T008] BEGIN — Hits: citation, label and snippet
function clip(text, max = SNIPPET_MAX) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, Math.max(0, max - 3))}...` : s;
}

/** A doc snippet: the first line holding a query token, else the first non-empty line. */
function docSnippet(entry, query) {
  const q = new Set(tokenize(query));
  const lines = String(entry.text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const hit = lines.find((l) => tokenize(l).some((t) => q.has(t)));
  return clip(hit ?? lines[0] ?? entry.heading ?? '');
}

/** The answer form of one ranked row. */
export function toHit(row, query) {
  const e = row.entry;
  const code = e.type === 'code';
  return {
    cite: code ? `${e.path}:${e.line}` : (e.cite ?? `${e.path}:${e.line}`),
    label: e.label,
    type: e.type,
    path: e.path,
    line: e.line,
    title: code ? `${e.kind} ${e.name}` : (e.heading || e.path),
    ...(code ? { name: e.name, kind: e.kind } : {}),
    fences: code ? (e.fences?.length ? [...e.fences] : [UNFENCED]) : [],
    snippet: code ? clip(e.signature || `${e.kind} ${e.name}`) : docSnippet(e, query),
    score: Math.round(row.score * 10000) / 10000,
  };
}
// [SCOPE 162 / T008] END

// [SCOPE 162 / T008] BEGIN — Render: text and JSON carry the same hits
// MODIFIED-BY: [SCOPE 162 / T024] — budgetHits always keeps the top hit, trimmed: exit 0 never prints zero hits
/** The text answer: the health line and notes first, then one block per hit. */
export function renderText({ hits, health = '', notes = [], query = '' }) {
  const lines = [];
  if (health) lines.push(health);
  for (const n of notes) lines.push(n);
  if (!hits.length) lines.push(`no match for "${clip(query, 80)}"`);
  hits.forEach((h, i) => {
    const fences = h.fences.length ? `  ${h.fences.join(' ')}` : '';
    lines.push(`${i + 1}. ${h.cite}  ${h.label}  ${h.title}${fences}`);
    if (h.snippet) lines.push(`   ${h.snippet}`);
  });
  return lines.join('\n');
}

/** The `--json` answer: the same hits, exit code, health and notes. */
export function renderJson(answer) {
  return JSON.stringify({ exit: answer.exit, query: answer.query, hits: answer.hits, health: answer.health, notes: answer.notes }, null, 2);
}

/**
 * Fit hits into the budget: at most `topK`, and the rendered text at most `tokenCap` tokens.
 * A hit that would overflow is tried once with a shorter snippet, then the list stops there.
 */
export function budgetHits(hits, { topK = ANSWER_TOP_K, tokenCap = ANSWER_TOKEN_CAP, health = '', notes = [], query = '' } = {}) {
  const out = [];
  const fits = (list) => estimateTokens(renderText({ hits: list, health, notes, query })) <= tokenCap;
  for (const h of hits.slice(0, topK)) {
    if (fits([...out, h])) {
      out.push(h);
      continue;
    }
    for (const max of [80, 0]) {
      const short = { ...h, snippet: max ? clip(h.snippet, max) : '' };
      if (fits([...out, short])) {
        out.push(short);
        break;
      }
    }
    break;
  }
  // A match never prints zero hits: when even the top hit does not fit, keep it trimmed to its
  // citation line (no snippet, short title), over the cap if it must be.
  if (!out.length && hits.length) out.push({ ...hits[0], title: clip(hits[0].title, 80), snippet: '' });
  return out;
}
// [SCOPE 162 / T008] END

// [SCOPE 162 / T008] BEGIN — Search: rank, decide the exit code, budget
/**
 * Search `entries` for `query`. Pure: no file, no network.
 * Returns { exit, query, hits, health, notes }.
 */
export function search(entries, query, { queryVector = null, vectorMap = null, health = '', notes = [], topK = ANSWER_TOP_K, tokenCap = ANSWER_TOKEN_CAP, minSimilarity = MIN_SIMILARITY } = {}) {
  const ranked = mergeRanks(keywordRank(entries, query), vectorRank(entries, queryVector, vectorMap, { min: minSimilarity }));
  const outNotes = [...notes];
  let exit = ranked.length ? EXIT.match : EXIT.none;
  if (isAmbiguous(ranked)) {
    exit = EXIT.ambiguous;
    outNotes.push('ambiguous: the top hits are Likely matches of about the same weight; add a path, kind or scope to the query');
  }
  const hits = budgetHits(
    ranked.map((r) => toHit(r, query)),
    { topK, tokenCap, health, notes: outNotes, query },
  );
  return { exit, query, hits, health, notes: outNotes };
}
// [SCOPE 162 / T008] END

// [SCOPE 162 / T008] BEGIN — ref(): refresh, embed, search (one function for CLI and MCP)
// MODIFIED-BY: [SCOPE 162 / T021] — a refresh failure still answers, with a health line; prune only a whole index
// MODIFIED-BY: [SCOPE 162 / T022] — the query vector goes through the project's query-vector cache
/** Embed calls one query may spend bringing the cache up to date. */
export const QUERY_EMBED_CALLS = 2;

/**
 * Answer `query` against the project at `root`.
 * Options: `refresh` (passed to refreshIndex), `source` (vector source; default from
 * `.wxai/project.json`), `embedCalls`, `topK`, `tokenCap`, `minSimilarity`.
 * Returns { exit, query, hits, health, notes, text, json }.
 */
export async function ref(root, query, opts = {}) {
  // A failed refresh (a locked or unwritable index file) never stops the answer: it is given
  // from the index as last saved, with one health line naming the failure.
  let refreshed = null;
  let refreshProblem = '';
  try {
    refreshed = refreshIndex(root, opts.refresh ?? {});
  } catch (err) {
    refreshProblem = `index refresh failed (${String(err?.code ?? err?.message ?? err).slice(0, 120)}); answered from the last saved index`;
  }
  const loaded = loadEntriesChecked(root);
  const entries = allEntries(loaded.index);
  const source = opts.source ?? vectorSource(root);
  const notes = refreshed?.message ? [refreshed.message] : [];

  // Prune cached vectors only against a whole index: refreshed, nothing behind, read back intact.
  const prune = Boolean(refreshed) && refreshed.behind === 0 && loaded.status === 'ok';
  let pending;
  try {
    pending = await embedPending(root, entries, { source, maxCalls: opts.embedCalls ?? QUERY_EMBED_CALLS, prune });
  } catch (err) {
    pending = { state: 'keyword-only', reason: `vector cache not updated (${String(err?.code ?? err?.message ?? err).slice(0, 120)})`, pending: 0 };
  }
  let health = '';
  let queryVector = null;
  let vectorMap = null;
  if (!source.enabled) {
    health = healthLine(pending);
  } else {
    const q = await embedQuery(query, { source, root });
    if (!q.vector) {
      health = healthLine({ state: 'keyword-only', reason: q.reason });
    } else {
      vectorMap = loadVectorMap(root, { model: q.model });
      if (!vectorMap.size) health = healthLine({ state: 'keyword-only', reason: pending.reason || 'no vectors yet' });
      else queryVector = q.vector;
      if (vectorMap.size && pending.pending > 0) notes.push(`${pending.pending} entries not embedded yet; keyword search covers them`);
    }
  }
  if (refreshProblem) health = [refreshProblem, health].filter(Boolean).join('; ');

  const answer = search(entries, query, { queryVector, vectorMap, health, notes, topK: opts.topK, tokenCap: opts.tokenCap, minSimilarity: opts.minSimilarity });
  return { ...answer, text: renderText(answer), json: renderJson(answer) };
}
// [SCOPE 162 / T008] END
