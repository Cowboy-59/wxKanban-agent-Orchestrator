// Project Reference command line (SCOPE-162 / SPEC-162 FR-011).
//
// `runRef(root, argv)` is the whole `ref` command: `wxkanban-agent ref` calls it, and so does
// the thin `_wxAI/ref/ref.mjs` entry the Cockpit and plain `node` use. A query goes through the
// shared `ref()` in search.mjs, the same function the stdio MCP tool calls (FR-012).
//
//   ref <query> [--json]   cited answer; exit 0 match, 3 ambiguous, 4 no match
//   ref --rebuild [--json] index everything from empty, embed what the cache lacks, report counts
//   ref --health [--json]  index counts, build and refresh times, vector state; reads only
//   ref --drift [--all] [--json]   task status against fenced code, one line per mismatch, specs
//                          from the fence baseline on (--all: every spec); reads only
//
// A usage error exits 2 and an unknown option is a usage error: nothing runs on a typo.
//
// Plain .mjs, node built-ins only: the kit ships without node_modules.

import { allEntries, indexCounts, loadEntries, readHealth, REF_INDEX_REL } from './store.mjs';
import { refreshIndex } from './refresh.mjs';
import { embedPending, REBUILD_PACE, vectorSource } from './vectors.mjs';
import { EXIT, ref } from './search.mjs';
import { driftReport } from './drift.mjs'; // [SCOPE 162 / T014] drift report

// [SCOPE 162 / T012] BEGIN — ref command: usage text and exit codes
// MODIFIED-BY: [SCOPE 162 / T019] — the --refresh <file...> line (Cockpit save trigger)
// MODIFIED-BY: [SCOPE 162 / T024] — the `--` line
// MODIFIED-BY: [SCOPE 162 / T025] — --drift [--all] line
/** Exit code of a usage error (EXIT in search.mjs holds the answer codes 0, 3, 4). */
export const USAGE_EXIT = 2;

export const REF_USAGE = [
  'Usage:',
  '  wxkanban-agent ref <query> [--json]   search the Project Reference, cited answer',
  '  wxkanban-agent ref --rebuild [--json] rebuild the index from empty and report counts',
  '  wxkanban-agent ref --health [--json]  index counts, refresh time and vector state',
  '  wxkanban-agent ref --drift [--all] [--json]  tasks whose status disagrees with their fenced code;',
  '                                        specs from the 2026-05-13 fence baseline on, --all for every spec',
  '  wxkanban-agent ref --refresh <file...> re-index just these files (the Cockpit runs it on save)',
  '',
  'Put -- before a query or file that starts with a dash: ref --refresh -- -odd-name.ts',
  'The index lives in .wxai/ref-index/ and refreshes itself on every query.',
  'Exit codes: 0 match, 3 ambiguous, 4 no match, 2 usage error.',
].join('\n');
// [SCOPE 162 / T012] END

// [SCOPE 162 / T012] BEGIN — ref command: parse the arguments
// MODIFIED-BY: [SCOPE 162 / T019] — --refresh mode: its words are file paths, at least one
// MODIFIED-BY: [SCOPE 162 / T024] — `--` ends the options: every later word is a query word or path, even one starting with -
// MODIFIED-BY: [SCOPE 162 / T025] — --all, allowed with --drift only
/**
 * Parse `ref` arguments. Returns { mode: 'query' | 'rebuild' | 'health' | 'drift' | 'refresh'
 * | 'help', query, paths, json, all, error }. `error` is set on an unknown option, two modes, a
 * mode with query words, --refresh with no file, --all without --drift, or no query at all.
 * After `--` nothing is an option.
 */
export function parseRefArgs(argv) {
  const out = { mode: 'query', query: '', paths: [], json: false, all: false, error: '' };
  const words = [];
  const modes = [];
  let optionsDone = false;
  for (const arg of argv ?? []) {
    const a = String(arg);
    if (optionsDone) words.push(a);
    else if (a === '--') optionsDone = true;
    else if (a === '--json') out.json = true;
    else if (a === '--all') out.all = true;
    else if (a === '--help' || a === '-h') modes.push('help');
    else if (a === '--rebuild') modes.push('rebuild');
    else if (a === '--health') modes.push('health');
    else if (a === '--drift') modes.push('drift');
    else if (a === '--refresh') modes.push('refresh');
    else if (a.startsWith('-')) {
      if (!out.error) out.error = `unknown option ${a}`;
    } else words.push(a);
  }
  if (modes.includes('help')) return { ...out, mode: 'help', error: '' };
  if (out.error) return out;
  if (modes.length > 1) return { ...out, error: `use one of ${modes.map((m) => `--${m}`).join(', ')}, not several` };
  if (out.all && modes[0] !== 'drift') return { ...out, error: '--all goes with --drift only' };
  if (modes.length === 1) {
    if (modes[0] === 'refresh') return words.length ? { ...out, mode: 'refresh', paths: words } : { ...out, mode: 'refresh', error: '--refresh needs at least one file' };
    if (words.length) return { ...out, mode: modes[0], error: `--${modes[0]} takes no query` };
    return { ...out, mode: modes[0] };
  }
  out.query = words.join(' ').trim();
  if (!out.query) out.error = 'no query given';
  return out;
}
// [SCOPE 162 / T012] END

// [SCOPE 162 / T012] BEGIN — ref --health: what the index holds, read only
/** The health report: stored health plus the vector source the project is set to now. */
export function healthReport(root, { source = vectorSource(root) } = {}) {
  const h = readHealth(root);
  const counts = indexCounts(loadEntries(root));
  const stored = h.vectors ?? { state: 'keyword-only', reason: 'not built' };
  const vectors = source.enabled
    ? { ...stored, source: source.kind }
    : { state: 'keyword-only', reason: source.reason, source: source.kind };
  const data = {
    index: REF_INDEX_REL,
    builtAt: h.builtAt,
    refreshedAt: h.refreshedAt,
    files: counts.files,
    entries: counts.entries,
    code: counts.code,
    doc: counts.doc,
    behind: h.behind ?? 0,
    vectors,
  };
  const lines = [
    `index: ${data.index}  ${data.files} files, ${data.entries} entries (${data.code} code, ${data.doc} doc)`,
    `built: ${data.builtAt ?? 'never'}  refreshed: ${data.refreshedAt ?? 'never'}`,
  ];
  if (vectors.state === 'available') {
    const pending = vectors.pending ? `, ${vectors.pending} pending` : '';
    lines.push(`vectors: available (${vectors.source}${vectors.model ? `, ${vectors.model}` : ''}, ${vectors.count ?? 0} cached${pending})`);
  } else {
    lines.push(`vectors: keyword-only (${vectors.reason || 'no vectors'})`);
  }
  if (data.behind > 0) lines.push(`behind: ${data.behind} files, run \`ref --rebuild\``);
  return { exit: EXIT.match, data, text: lines.join('\n') };
}
// [SCOPE 162 / T012] END

// [SCOPE 162 / T012] BEGIN — ref --rebuild: index from empty, embed, report counts
// MODIFIED-BY: [SCOPE 162 / T027] — hosted embed calls are paced (REBUILD_PACE) with a stderr progress line every 10 calls
/** Rebuild the index (vectors kept), embed every entry the cache lacks, report the counts. */
export async function rebuildReport(root, { refresh = {}, source = vectorSource(root), pace = rebuildPace() } = {}) {
  const r = refreshIndex(root, { ...refresh, rebuild: true });
  const v = await embedPending(root, allEntries(loadEntries(root)), { source, pace });
  const data = {
    files: r.counts.files,
    entries: r.counts.entries,
    code: r.counts.code,
    doc: r.counts.doc,
    elapsedMs: r.elapsedMs,
    vectors: { state: v.state, reason: v.reason, source: v.source, model: v.model, calls: v.calls, embedded: v.embedded, cached: v.cached, pending: v.pending, kept: v.kept },
  };
  const lines = [`rebuilt: ${data.files} files, ${data.entries} entries (${data.code} code, ${data.doc} doc) in ${(data.elapsedMs / 1000).toFixed(1)} s`];
  if (v.state === 'available') {
    lines.push(`vectors: ${v.embedded} embedded in ${v.calls} calls, ${v.cached} cached${v.pending ? `, ${v.pending} pending` : ''}${v.kept ? `, ${v.kept} kept back by the scrub` : ''}${v.retried ? `, ${v.retried} retried after the provider's rate limit` : ''}`);
  } else {
    lines.push(`vectors: keyword-only (${v.reason || 'no vectors'})`);
  }
  return { exit: EXIT.match, data, text: lines.join('\n') };
}
// [SCOPE 162 / T012] END

// [SCOPE 162 / T027] BEGIN — The rebuild's pace and its stderr progress line (FR-020)
/** REBUILD_PACE plus a progress line on stderr every 10 calls: counts and minutes left, no item text. */
export function rebuildPace({ write = (s) => process.stderr.write(s) } = {}) {
  return {
    ...REBUILD_PACE,
    onProgress: ({ calls, embedded, total, minutesLeft }) => {
      if (calls % 10 === 0 || embedded === total) write(`ref: embedded ${embedded} of ${total} (${calls} calls), about ${minutesLeft} min left\n`);
    },
  };
}
// [SCOPE 162 / T027] END

// [SCOPE 162 / T012] BEGIN — runRef: the whole ref command
// MODIFIED-BY: [SCOPE 162 / T014] — --drift runs the read-only drift report (deps.drift seams)
// MODIFIED-BY: [SCOPE 162 / T019] — --refresh <file...> re-indexes just those files, no vectors, no network
// MODIFIED-BY: [SCOPE 162 / T025] — --drift --all passes { all } to the drift report
/**
 * Run `ref` for the project at `root` with `argv` (the words after `ref`).
 * `deps` carries test seams: `source` (vector source), `refresh` (refreshIndex options).
 * Returns { exit, text } where `text` is what the command prints (JSON with --json).
 */
export async function runRef(root, argv, deps = {}) {
  const args = parseRefArgs(argv);
  if (args.mode === 'help') return { exit: EXIT.match, text: REF_USAGE };
  if (args.error) return { exit: USAGE_EXIT, text: `ref: ${args.error}\n\n${REF_USAGE}` };
  const source = deps.source;
  if (args.mode === 'health') {
    const r = healthReport(root, source ? { source } : {});
    return { exit: r.exit, text: args.json ? JSON.stringify(r.data, null, 2) : r.text };
  }
  if (args.mode === 'rebuild') {
    const r = await rebuildReport(root, { refresh: deps.refresh ?? {}, ...(source ? { source } : {}), ...(deps.pace !== undefined ? { pace: deps.pace } : {}) });
    return { exit: r.exit, text: args.json ? JSON.stringify(r.data, null, 2) : r.text };
  }
  if (args.mode === 'drift') {
    const r = driftReport(root, deps.drift ?? {}, { all: args.all });
    return { exit: r.exit, text: args.json ? JSON.stringify(r.data, null, 2) : r.text };
  }
  if (args.mode === 'refresh') {
    const paths = args.paths.map((p) => p.replace(/\\/g, '/').replace(/^\.\//, ''));
    const r = refreshIndex(root, { ...(deps.refresh ?? {}), paths });
    const data = { paths, reindexed: r.reindexed, removed: r.removed, elapsedMs: r.elapsedMs, entries: r.counts.entries };
    const text = `refreshed: ${paths.length} ${paths.length === 1 ? 'file' : 'files'} (${r.reindexed} re-indexed, ${r.removed} removed) in ${(r.elapsedMs / 1000).toFixed(1)} s`;
    return { exit: EXIT.match, text: args.json ? JSON.stringify(data, null, 2) : text };
  }
  const answer = await ref(root, args.query, { refresh: deps.refresh, ...(source ? { source } : {}) });
  return { exit: answer.exit, text: args.json ? answer.json : answer.text };
}
// [SCOPE 162 / T012] END
