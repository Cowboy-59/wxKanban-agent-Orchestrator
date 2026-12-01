// The Ask Gate's semantic backend: the Project Reference index (SPEC-162 FR-014, SCOPE-142
// Amendment C). It replaces the retired OpenViking service.
//
// Backend shape (contract C2): { name: 'ref', available(), search(query, scopes), lastMode }
//   scopes = [{ tier, name, root, label? }] as search.mjs builds them.
//
// How one question is scored, repo tier (the main repo's own decisions/ledger.yaml):
//   - the ledger is chunked exactly as the reference index chunks it (one entry per D-nnnn), read
//     fresh on every call, so a decision recorded a second ago is found and nothing is written;
//   - keyword score, 0..1, deterministic: the mean of
//       coverage  the share of the question's words, weighted by how rare each is in the ledger
//                 (BM25 idf over the reference tokenizer), that the entry contains, and
//       overlap   the gate's own token overlap of question and entry (file.mjs scoreEntry);
//   - when the project has vectors (the reference vector cache and a query vector within the
//     embed budget), an entry whose cosine similarity clears the reference minimum but whose
//     keyword score is below the context floor is lifted to the floor: it shows as context, it
//     never answers. Without vectors the answer is keyword-only and `lastMode` says so.
// Linked repos and the global tier are searched by the file backend, each hit tagged with its
// scope, so search.mjs re-derives every hit against the ledger it came from.
//
// The ledger stays the only source of answers: search.mjs re-derives eligibility from the real
// ledger for every hit (FR-008), and the match threshold decides what may answer.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { entryText as ledgerText, fileBackend, scoreEntry } from './file.mjs';
import { readLedger } from './ledger.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

// [SCOPE 162 / T016] BEGIN — Reference backend constants and library loader
/** Longest wait for a query vector; past it the answer is keyword-only. */
export const QUERY_EMBED_MS = 800;
/** A vector-only match is lifted to this score: context, never an answer (search.mjs CONTEXT_FLOOR). */
export const VECTOR_CONTEXT_SCORE = 0.2;
export const REF_LEDGER_PATH = join('decisions', 'ledger.yaml');

/** The reference library, or null when `_wxAI/ref` is not installed (then file search alone runs). */
export async function loadRefLib(refDir = join(HERE, '..', 'ref', 'lib')) {
  const files = ['text.mjs', 'search.mjs', 'store.mjs', 'vectors.mjs'];
  if (!files.every((f) => existsSync(join(refDir, f)))) return null;
  try {
    const [text, search, store, vectors] = await Promise.all(files.map((f) => import(pathToFileURL(join(refDir, f)).href)));
    return {
      chunkLedger: text.chunkLedger,
      tokenize: search.tokenize,
      vectorRank: search.vectorRank,
      minSimilarity: search.MIN_SIMILARITY,
      indexText: store.entryText,
      vectorSource: vectors.vectorSource,
      embedQuery: vectors.embedQuery,
      loadVectorMap: vectors.loadVectorMap,
    };
  } catch {
    return null;
  }
}
// [SCOPE 162 / T016] END

// [SCOPE 162 / T016] BEGIN — Keyword score of a question against ledger chunks
/**
 * [{ id, score }] for every chunk, 0..1 rounded to 3 places: the mean of idf-weighted coverage
 * (reference tokenizer) and the gate's token overlap with the parsed ledger entry.
 */
export function ledgerScores(question, chunks, entriesById, { tokenize, indexText }) {
  const docs = chunks.map((c) => new Set(tokenize(indexText(c))));
  const df = new Map();
  for (const d of docs) for (const t of d) df.set(t, (df.get(t) ?? 0) + 1);
  const n = chunks.length;
  const idf = (t) => {
    const k = df.get(t) ?? 0;
    return Math.log(1 + (n - k + 0.5) / (k + 0.5));
  };
  const terms = [...new Set(tokenize(question))];
  const weights = terms.map(idf);
  const total = weights.reduce((a, w) => a + w, 0);
  return chunks.map((c, i) => {
    let got = 0;
    terms.forEach((t, j) => { if (docs[i].has(t)) got += weights[j]; });
    const coverage = total > 0 ? got / total : 0;
    const entry = entriesById.get(c.cite);
    const overlap = entry ? scoreEntry(question, entry) : 0;
    return { id: c.cite, score: Math.round(((coverage + overlap) / 2) * 1000) / 1000 };
  });
}
// [SCOPE 162 / T016] END

// [SCOPE 162 / T016] BEGIN — Query vector inside the embed budget
async function queryVector(lib, question, source, ms) {
  if (!source?.enabled) return { vector: null, reason: source?.reason || 'vectors off' };
  let timer;
  const late = new Promise((done) => {
    timer = setTimeout(() => done({ vector: null, reason: `no query vector within ${ms} ms` }), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([lib.embedQuery(question, { source }), late]);
  } catch (err) {
    return { vector: null, reason: String(err?.message ?? err) };
  } finally {
    clearTimeout(timer);
  }
}
// [SCOPE 162 / T016] END

// [SCOPE 162 / T016] BEGIN — The reference backend
/**
 * The Ask Gate backend over the reference index. `lib` is loadRefLib()'s result (tests inject one);
 * `source` overrides the project's vector source (tests and the threshold run pass { enabled: false }).
 */
export function createRefBackend({ lib, source, embedMs = QUERY_EMBED_MS } = {}) {
  const backend = {
    name: 'ref',
    lastMode: '',
    available: () => Boolean(lib),
    async search(query, scopes) {
      const list = Array.isArray(scopes) ? scopes : [];
      const repo = list.find((s) => s.tier === 'repo' && s.name === 'repo') ?? null;
      const items = [];
      if (repo) {
        const path = join(repo.root, REF_LEDGER_PATH);
        const chunks = existsSync(path) ? lib.chunkLedger(readFileSync(path, 'utf8')) : [];
        let entries = [];
        try { entries = readLedger(repo.root); } catch { entries = []; }
        const byId = new Map(entries.map((e) => [e.id, e]));
        const scores = ledgerScores(query, chunks, byId, lib);
        const src = source ?? lib.vectorSource(repo.root);
        const q = chunks.length ? await queryVector(lib, query, src, embedMs) : { vector: null, reason: 'empty ledger' };
        const sims = new Map();
        if (q.vector) {
          const map = lib.loadVectorMap(repo.root, { model: q.model });
          for (const { entry, score } of lib.vectorRank(chunks, q.vector, map, { min: lib.minSimilarity })) sims.set(entry.cite, score);
          backend.lastMode = map.size ? 'hybrid' : 'keyword-only: no vectors yet';
        } else {
          backend.lastMode = `keyword-only: ${q.reason}`;
        }
        scores.forEach(({ id, score }) => {
          const entry = byId.get(id);
          const similarity = sims.get(id);
          if (!entry || (score <= 0 && similarity === undefined)) return;
          const lifted = similarity !== undefined && score < VECTOR_CONTEXT_SCORE ? VECTOR_CONTEXT_SCORE : score;
          items.push({ id, tier: 'repo', scope: repo.name, score: lifted, text: ledgerText(entry, repo.label), ...(similarity !== undefined ? { similarity } : {}) });
        });
      }
      for (const scope of list.filter((s) => s !== repo)) {
        for (const hit of fileBackend.search(query, [scope])) items.push({ ...hit, scope: scope.name });
      }
      return items;
    },
  };
  return backend;
}

/** The backends the gate and the search CLI try, in order: the reference index, then file search. */
export async function refBackends({ loadLib = loadRefLib } = {}) {
  const lib = await loadLib();
  return lib ? [createRefBackend({ lib }), fileBackend] : [fileBackend];
}
// [SCOPE 162 / T016] END
