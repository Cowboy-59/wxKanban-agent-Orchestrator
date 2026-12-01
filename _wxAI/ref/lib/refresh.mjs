// Project Reference refresh on query (SCOPE-162 / SPEC-162 FR-007).
//
// Every `ref` query first brings the index up to date, cheaply:
//
//   1. list the project's docs (text indexer) and code files (symbol indexers)
//   2. stat each file; one whose mtime and size match its stored record is reused unread,
//      the same staleness key the SCOPE-137 facts cache uses
//   3. re-index the changed files only, hashing only their content
//   4. stop when the per-refresh time budget (ruling 4: 3 s) runs out; what is left is reported
//      as "N files behind, run `ref --rebuild`" with the real count
//
// Files that are gone are dropped, and links from unchanged entries that pointed at a re-indexed
// file are re-pointed at its new entry by path and name, or dropped when the target is gone.
// `--rebuild` indexes everything into a new set, no budget, and swaps it in with one atomic
// write (the vector cache is kept); a kill part way leaves the old index intact.
//
// Plain .mjs with no dependency: the kit ships without node_modules.

import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { gitVisibleFiles, norm, SKIP_DIRS, walkSourceFiles } from '../../impact/lib/graph.mjs';
import { loadTypeScript } from '../../impact/lib/exports.mjs';
import { loadAliases } from '../../impact/lib/aliases.mjs';
import { contentHash, indexCounts, loadEntriesChecked, readCodeFacts, saveEntries, writeHealth } from './store.mjs';
import { indexDocFile, listDocFiles } from './text.mjs';
import { buildTsEntries, isTsFile } from './symbols-ts.mjs';
import { buildOtherEntries, GENERIC_MAX_BYTES, isSecretPath, provenSymbolStacks } from './symbols-other.mjs';

// [SCOPE 162 / T007] BEGIN — Refresh: time budget and what the code indexer reads
/** Per-refresh time budget in milliseconds (spec-time ruling 4: 3 seconds). */
export const REFRESH_BUDGET_MS = 3000;

/** Changed files indexed between two clock checks on a budgeted refresh. */
export const REFRESH_GROUP = 16;

/** Path prefixes the code indexer never reads: test fixtures, the local indexes, worktrees. */
const SKIP_PREFIXES = ['_wxAI/ref/fixtures/', '_wxAI/impact/fixtures/', '.wxai/', '.claude/worktrees/'];
const SKIP_SEGMENTS = new Set([...SKIP_DIRS, '.history', '.wxai']);
const LOCKFILES = new Set(['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'composer.lock', 'gemfile.lock', 'cargo.lock', 'poetry.lock']);
const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.svgz', '.tif', '.tiff', '.psd',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.zip', '.gz', '.tgz', '.7z', '.rar', '.tar', '.vsix', '.jar', '.war',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.mp3', '.mp4', '.mov', '.wav', '.webm', '.avi', '.ogg',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.class', '.pyc', '.o', '.obj',
  '.db', '.sqlite', '.sqlite3', '.lockb',
  '.map', '.jsonl', '.log',
]);
// [SCOPE 162 / T007] END

// [SCOPE 162 / T007] BEGIN — Refresh: list the code files the symbol indexers read
/** True when the code indexer reads this repo-relative path. Docs (*.md) belong to the text indexer. */
export function isCodeCandidate(path) {
  const p = norm(path);
  const lower = p.toLowerCase();
  if (SKIP_PREFIXES.some((x) => lower.startsWith(x.toLowerCase()))) return false;
  const parts = p.split('/');
  if (parts.slice(0, -1).some((s) => SKIP_SEGMENTS.has(s))) return false;
  const name = parts[parts.length - 1].toLowerCase();
  if (lower.endsWith('.md') || LOCKFILES.has(name) || lower.endsWith('.min.js')) return false;
  const dot = name.lastIndexOf('.');
  if (dot > 0 && BINARY_EXT.has(name.slice(dot))) return false;
  return !isSecretPath(p);
}

/**
 * Every code file the symbol indexers read, repo-relative, sorted: the files git shows (tracked
 * plus untracked, ignored left out), or a folder walk outside a git tree.
 */
export function listCodeFiles(root) {
  const visible = gitVisibleFiles(root);
  const all = visible ? [...visible] : walkSourceFiles(root, root, [], [''], SKIP_SEGMENTS);
  return all.map(norm).filter(isCodeCandidate).sort();
}
// [SCOPE 162 / T007] END

// [SCOPE 162 / T007] BEGIN — Refresh: re-point links after files were re-indexed
const CODE_ID_RE = /^code:(.+):(\d+):(.+)$/;

/**
 * Re-point every link whose target no longer exists at the entry with the same path and name
 * (its line moved), and drop a link whose target is gone. Mutates the records in `files`.
 */
export function remapEdges(files) {
  const ids = new Set();
  const byPathName = new Map();
  for (const [p, rec] of Object.entries(files)) {
    for (const e of rec.entries ?? []) {
      if (e.type !== 'code') continue;
      ids.add(e.id);
      byPathName.set(`${p}\n${e.name}`, e.id);
    }
  }
  let changed = 0;
  for (const rec of Object.values(files)) {
    if (rec.source !== 'code') continue;
    for (const e of rec.entries ?? []) {
      if (!e.edges?.some((g) => !ids.has(g.to))) continue;
      const next = [];
      for (const g of e.edges) {
        if (ids.has(g.to)) {
          next.push(g);
          continue;
        }
        const m = CODE_ID_RE.exec(g.to);
        const to = m ? byPathName.get(`${m[1]}\n${m[3]}`) : undefined;
        if (to && !next.some((x) => x.to === to && x.kind === g.kind)) next.push({ ...g, to });
      }
      e.edges = next;
      changed++;
    }
  }
  return changed;
}
// [SCOPE 162 / T007] END

// [SCOPE 162 / T007] BEGIN — Refresh: index one changed code file
/** Code entries of the given records, split by indexer, for linking from a changed file. */
function knownCode(files, skip) {
  const ts = [];
  const other = [];
  for (const [p, rec] of Object.entries(files)) {
    if (rec.source !== 'code' || skip.has(p)) continue;
    for (const e of rec.entries ?? []) (isTsFile(p) ? ts : other).push(e);
  }
  return { ts, other };
}

/**
 * Index records for a group of changed files: { path: { m, s, h, source, entries } }. Code files
 * of the group are parsed together, so links between them resolve; links to the rest of the
 * index resolve through `files` (the records known so far). An unreadable file is left out.
 */
function indexGroup(root, group, files, ctx) {
  const out = {};
  const ts = new Map();
  const other = new Map();
  const meta = new Map();
  for (const { path, source, st } of group) {
    if (source === 'doc') {
      const rec = indexDocFile(root, path);
      if (rec) out[path] = rec;
      continue;
    }
    if (st.size > GENERIC_MAX_BYTES) {
      out[path] = { m: st.mtimeMs, s: st.size, h: '', source: 'code', entries: [] };
      continue;
    }
    let src;
    try {
      src = readFileSync(join(root, path), 'utf8');
    } catch {
      continue;
    }
    (isTsFile(path) ? ts : other).set(path, src);
    meta.set(path, { m: st.mtimeMs, s: st.size, h: contentHash(src) });
  }
  if (!meta.size) return out;
  const known = knownCode(files, new Set(meta.keys()));
  const built = new Map();
  if (ts.size) for (const [p, list] of buildTsEntries({ sources: ts, ts: ctx.ts, facts: ctx.facts, aliases: ctx.aliases, known: known.ts, ...ctx.fences }).files) built.set(p, list);
  if (other.size) for (const [p, list] of buildOtherEntries({ sources: other, proven: ctx.proven, known: known.other, ...ctx.fences }).files) built.set(p, list);
  for (const [p, m] of meta) out[p] = { ...m, source: 'code', entries: built.get(p) ?? [] };
  return out;
}
// [SCOPE 162 / T007] END

// [SCOPE 162 / T007] BEGIN — Refresh: the "files behind" line
/** "N files behind, run `ref --rebuild`", or '' when the index is current. */
export function behindMessage(n) {
  if (!n) return '';
  return `${n} ${n === 1 ? 'file' : 'files'} behind, run \`ref --rebuild\``;
}
// [SCOPE 162 / T007] END

// [SCOPE 162 / T007] BEGIN — Refresh: bring the index up to date within the time budget
// MODIFIED-BY: [SCOPE 162 / T019] — `paths`: refresh only the given files (the Cockpit save trigger)
// MODIFIED-BY: [SCOPE 162 / T021] — rebuild builds a new set and swaps it in; `loaded` reports a corrupt entries.json
/**
 * Refresh the index of the project at `root`.
 *   budgetMs   time budget (default ruling 4); ignored by `rebuild`
 *   clock      () => ms, injectable for tests
 *   rebuild    index everything into a new set, then swap it in with one atomic write (vectors
 *              kept); a run killed part way leaves the old index as it was
 *   paths      refresh only these repo-relative files, every other record kept as it is; a path
 *              the full refresh would not index is dropped from the index (ignored by `rebuild`)
 *   listDocs / listCode   file listers, injectable for tests
 *   loadTs, facts, aliases, proven, fencesAt   indexer inputs, injectable for tests
 * Returns { files, reindexed, removed, behind, elapsedMs, counts, message, loaded }, where
 * `loaded` is how the stored entries loaded: 'ok' | 'missing' | 'old' | 'corrupt' ('rebuild' on a
 * rebuild, which does not read them).
 */
export function refreshIndex(root, opts = {}) {
  const clock = opts.clock ?? Date.now;
  const start = clock();
  const rebuild = Boolean(opts.rebuild);
  const budgetMs = rebuild ? Infinity : (opts.budgetMs ?? REFRESH_BUDGET_MS);
  // A rebuild starts from an empty set in memory and never clears the stored index first: the
  // new set replaces entries.json in one atomic write at the end (saveEntries), so a kill part
  // way leaves the old index whole.
  const stored = rebuild ? { index: { files: {} }, status: 'rebuild' } : loadEntriesChecked(root);
  const prev = stored.index.files;

  const docs = (opts.listDocs ?? listDocFiles)(root).map(norm);
  const docSet = new Set(docs);
  const code = (opts.listCode ?? listCodeFiles)(root).map(norm).filter((p) => !docSet.has(p));
  const only = !rebuild && Array.isArray(opts.paths) ? new Set(opts.paths.map(norm)) : null;
  const wanted = [...docs.map((p) => [p, 'doc']), ...code.map((p) => [p, 'code'])]
    .filter(([p]) => !only || only.has(p))
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const next = only ? Object.fromEntries(Object.entries(prev).filter(([p]) => !only.has(p))) : {};
  const todo = [];
  for (const [path, source] of wanted) {
    let st;
    try {
      st = statSync(join(root, path));
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const old = prev[path];
    if (old && old.source === source && old.m === st.mtimeMs && old.s === st.size) next[path] = old;
    else todo.push({ path, source, st });
  }
  const live = new Set([...Object.keys(next), ...todo.map((t) => t.path)]);
  const removed = Object.keys(prev).filter((p) => !live.has(p)).length;

  let ctx = null;
  const context = () => {
    if (ctx) return ctx;
    const loadTs = opts.loadTs ?? loadTypeScript;
    let aliases = opts.aliases;
    if (!aliases) {
      try {
        aliases = loadAliases(root);
      } catch {
        aliases = [];
      }
    }
    ctx = {
      ts: loadTs(root),
      facts: opts.facts ?? readCodeFacts(root),
      aliases,
      proven: opts.proven ?? provenSymbolStacks(),
      fences: opts.fencesAt ? { fencesAt: opts.fencesAt } : {},
    };
    return ctx;
  };

  // A rebuild indexes everything in one group; a budgeted refresh checks the clock per group.
  const groupSize = rebuild ? Math.max(1, todo.length) : (opts.groupSize ?? REFRESH_GROUP);
  let reindexed = 0;
  let behind = 0;
  for (let i = 0; i < todo.length; i += groupSize) {
    if (clock() - start >= budgetMs) {
      behind = todo.length - i;
      // Keep the stale record of a file left behind, so it stays findable until it is re-indexed.
      for (const t of todo.slice(i)) if (prev[t.path]?.source === t.source) next[t.path] = prev[t.path];
      break;
    }
    const group = todo.slice(i, i + groupSize);
    // Links resolve against everything current plus the old records of files still to come.
    const known = { ...next };
    for (const t of todo.slice(i)) if (prev[t.path] && !next[t.path]) known[t.path] = prev[t.path];
    Object.assign(next, indexGroup(root, group, known, context()));
    reindexed += group.length;
  }

  if (reindexed || removed) remapEdges(next);
  if (reindexed || removed || rebuild) saveEntries(root, next);
  const counts = indexCounts({ files: next });
  const now = new Date().toISOString();
  // A paths refresh checked only those files, so it leaves the whole-index refresh time alone.
  writeHealth(root, { ...(only ? {} : { refreshedAt: now }), ...(rebuild ? { builtAt: now } : {}), files: counts.files, entries: counts.entries, ...(only ? {} : { behind }) });
  const message = [stored.status === 'corrupt' ? 'the stored index was unreadable; re-indexed from the files' : '', behindMessage(behind)].filter(Boolean).join('; ');
  return { files: wanted.length, reindexed, removed, behind, elapsedMs: clock() - start, counts, message, loaded: stored.status };
}
// [SCOPE 162 / T007] END
