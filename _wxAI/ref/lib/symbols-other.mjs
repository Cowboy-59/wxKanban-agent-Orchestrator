// Project Reference: code symbols for every non-JS/TS file (SCOPE-162 / SPEC-162 FR-003).
//
// Files of an offered stack (python, ruby, go, java and kotlin, php, C# and VB) are read with the
// `symbols` patterns in the impact profiles (`extractProfileSymbols`). A stack's declarations stay
// Likely until every proof fixture for it passes (`provenSymbolStacks`), then they are Confirmed.
// Links between declarations are matched by name, so they are always Likely.
//
// Any other file goes to the generic fallback: its path, its headings and the identifiers it
// defines, all Likely. Secret-looking files (.env, keys, certificates) are never read.
//
// Plain .mjs, node built-ins only: the kit ships without node_modules.

import { readFileSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { extractProfileSymbols } from '../../impact/lib/polyglot.mjs';
import { profileFor } from '../../impact/lib/profiles.mjs';
import { norm } from '../../impact/lib/graph.mjs';
import { makeCodeEntry } from './store.mjs';
import { fencesAtFor } from './fences.mjs';
import { entryIdOf, isTsFile, MAX_NAME_CANDIDATES } from './symbols-ts.mjs';
import { stackFixtures } from '../fixtures/stack-symbols.mjs';

// [SCOPE 162 / T005] BEGIN — Other-stack symbols: shared shapes and limits
/** Declaration kinds that hold members; a call is never attributed to one of these. */
export const CONTAINER_KINDS = new Set(['class', 'interface', 'struct', 'module', 'trait', 'enum', 'record', 'object']);

/** Declaration kinds a call can land on. */
const CALLABLE_KINDS = new Set(['function', 'method']);

/** Generic fallback limits: bigger files are skipped, and one file yields at most this many entries. */
export const GENERIC_MAX_BYTES = 1024 * 1024;
export const GENERIC_MAX_ENTRIES = 200;

/** Secret-looking file names: never read, never indexed. Path is normalized to forward slashes. */
const SECRET_NAME_RE = /(?:^|\x2f)(?:\.env(?:\..*)?|id_rsa[^\x2f]*|id_dsa[^\x2f]*|id_ecdsa[^\x2f]*|id_ed25519[^\x2f]*)$|\.(?:pem|key|p12|pfx|crt|cer|der|jks|keystore|asc|gpg)$/i;

/** True when a path names a secret-looking file the Reference must never open. */
export const isSecretPath = (path) => SECRET_NAME_RE.test(norm(path));
// [SCOPE 162 / T005] END

// [SCOPE 162 / T005] BEGIN — Other-stack symbols: entries and name-matched links from the profiles
// MODIFIED-BY: [SCOPE 162 / T006] — fence labels from the source by default (SPEC-162 FR-004)
// MODIFIED-BY: [SCOPE 162 / T007] — `known` entries of unchanged files resolve links on refresh (SPEC-162 FR-007)
/**
 * Code entries for every non-JS/TS file in `sources` (Map path to text).
 * `proven` is the set of profile langs whose proof fixtures pass; `fencesAt(path, src)` returns
 * `(line) => fence labels`. `known` holds code entries of files NOT in `sources` (an incremental
 * refresh): links may land on them; they get no entries. Returns { files: Map(path to entries) }.
 */
export function buildOtherEntries({ sources, proven = provenSymbolStacks(), fencesAt = fencesAtFor, known = [] }) {
  const parsed = new Map();
  const generic = new Map();
  for (const [raw, src] of sources) {
    const p = norm(raw);
    if (isTsFile(p) || isSecretPath(p)) continue;
    const r = extractProfileSymbols(src, p);
    if (r) parsed.set(p, { r, src });
    else generic.set(p, src);
  }

  // Index every profile declaration by lang and short name, for name matching.
  const byShort = new Map();
  for (const [p, { r }] of parsed) {
    if (!byShort.has(r.lang)) byShort.set(r.lang, new Map());
    const m = byShort.get(r.lang);
    for (const d of r.decls) {
      if (!m.has(d.short)) m.set(d.short, []);
      m.get(d.short).push({ path: p, d });
    }
  }
  for (const e of known) {
    const lang = profileFor(e.path)?.lang;
    if (!lang || parsed.has(e.path) || isTsFile(e.path)) continue;
    if (!byShort.has(lang)) byShort.set(lang, new Map());
    const dot = e.name.lastIndexOf('.');
    const short = dot > 0 ? e.name.slice(dot + 1) : e.name;
    const m = byShort.get(lang);
    if (!m.has(short)) m.set(short, []);
    m.get(short).push({ path: e.path, d: { name: e.name, short, kind: e.kind, line: e.line } });
  }
  const candidates = (lang, short, keep) => {
    const list = (byShort.get(lang)?.get(short) ?? []).filter((c) => keep.has(c.d.kind));
    return list.length > MAX_NAME_CANDIDATES ? [] : list;
  };

  const files = new Map();
  for (const [p, { r, src }] of parsed) {
    const edges = new Map();
    const add = (from, t, kind) => {
      if (t.path === p && t.d.name === from.name) return;
      if (!edges.has(from.name)) edges.set(from.name, new Map());
      const to = entryIdOf(t.path, t.d);
      edges.get(from.name).set(`${kind}>${to}`, { to, kind, label: 'Likely' });
    };
    for (const d of r.decls) {
      for (const base of d.extends ?? []) for (const t of candidates(r.lang, base, CONTAINER_KINDS)) add(d, t, 'extends');
      for (const base of d.implements ?? []) for (const t of candidates(r.lang, base, CONTAINER_KINDS)) add(d, t, 'implements');
    }
    const atLine = new Map(r.decls.map((d) => [d.line, d]));
    for (const c of r.calls) {
      const from = atLine.get(c.fromLine);
      if (!from || CONTAINER_KINDS.has(from.kind)) continue;
      for (const t of candidates(r.lang, c.name, CALLABLE_KINDS)) add(from, t, 'calls');
    }
    const lines = src.split(/\r?\n/);
    const labelsAt = fencesAt(p, src);
    const label = proven.has(r.lang) ? 'Confirmed' : 'Likely';
    files.set(
      p,
      r.decls.map((d) =>
        makeCodeEntry({
          path: p,
          line: d.line,
          name: d.name,
          kind: d.kind,
          signature: lines[d.line - 1] ?? '',
          label,
          fences: labelsAt(d.line),
          edges: [...(edges.get(d.name)?.values() ?? [])],
        }),
      ),
    );
  }

  for (const [p, src] of generic) {
    const labelsAt = fencesAt(p, src);
    const found = extractGenericSymbols(src, p);
    if (!found) continue;
    files.set(
      p,
      found.map((d) => makeCodeEntry({ path: p, line: d.line, name: d.name, kind: d.kind, signature: d.signature, label: 'Likely', fences: labelsAt(d.line) })),
    );
  }
  return { files };
}
// [SCOPE 162 / T005] END

// [SCOPE 162 / T005] BEGIN — Generic fallback: path, headings and defined identifiers for any file
const DOC_EXT = new Set(['.md', '.markdown', '.mdx', '.txt', '.rst', '.adoc', '.asciidoc', '.org']);
const CONFIG_EXT = new Set(['.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.properties']);
const SHELL_EXT = new Set(['.sh', '.bash', '.zsh', '.ksh']);

const MD_HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const ADOC_HEADING_RE = /^(={1,6})\s+(\S.*)$/;
const ORG_HEADING_RE = /^(\*{1,6})\s+(\S.*)$/;
const UNDERLINE_RE = /^\s*(?:={3,}|-{3,}|~{3,}|\^{3,})\s*$/;
const SECTION_RE = /^\s*\[\[?\s*([^\[\]]+?)\s*\]\]?\s*$/;
const KEY_RE = /^([A-Za-z_][\w.-]*)\s*[:=](?![:=])/;
const SHELL_FN_RE = /^\s*(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\s*\)/;
const SQL_DEF_RE = /^\s*create\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?(table|view|function|procedure|index|trigger|type|schema)\s+(?:if\s+not\s+exists\s+)?([\w.\x22\x60]+)/i;
const DEF_RE =
  /^\s*(?:(?:pub(?:\([^)]*\))?|export|public|private|protected|internal|static|async|extern|inline|unsafe|final|abstract|open|override|local|const|sealed|data)\s+)*(fn|func|function|def|defn|defmacro|sub|proc|procedure|macro|class|struct|union|enum|trait|interface|impl|module|type|object|record|protocol)\s+([A-Za-z_$][\w$]*(?:(?:::|\.)[A-Za-z_$][\w$]*)*[!?]?)/;

const DEF_KIND = {
  fn: 'function',
  func: 'function',
  function: 'function',
  def: 'function',
  defn: 'function',
  defmacro: 'function',
  sub: 'function',
  proc: 'function',
  procedure: 'function',
  macro: 'function',
  class: 'class',
  object: 'class',
  record: 'class',
  struct: 'struct',
  union: 'struct',
  enum: 'enum',
  trait: 'trait',
  protocol: 'interface',
  interface: 'interface',
  impl: 'impl',
  module: 'module',
  type: 'type',
};

/**
 * Entries any file yields without a stack profile: { name, kind, line, signature } per hit,
 * the file itself first. Returns null for a secret-looking, binary or oversized file.
 */
export function extractGenericSymbols(src, path) {
  const p = norm(path);
  if (isSecretPath(p) || src.length > GENERIC_MAX_BYTES || src.includes('\u0000')) return null;
  const ext = extname(p).toLowerCase();
  const out = [{ name: basename(p), kind: 'file', line: 1, signature: p }];
  const seen = new Set();
  const push = (line, name, kind, text) => {
    if (seen.has(line) || out.length >= GENERIC_MAX_ENTRIES || !name) return;
    seen.add(line);
    out.push({ name: name.trim(), kind, line, signature: text });
  };
  const lines = src.split(/\r?\n/);
  const doc = DOC_EXT.has(ext);
  let fenced = false;
  for (let i = 0; i < lines.length && out.length < GENERIC_MAX_ENTRIES; i++) {
    const text = lines[i];
    const line = i + 1;
    if (doc && /^\s*(?:\x60{3,}|~{3,})/.test(text)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    let m;
    if (doc) {
      if ((ext === '.adoc' || ext === '.asciidoc') && (m = ADOC_HEADING_RE.exec(text))) push(line, m[2], 'heading', text);
      else if (ext === '.org' && (m = ORG_HEADING_RE.exec(text))) push(line, m[2], 'heading', text);
      else if ((m = MD_HEADING_RE.exec(text))) push(line, m[2], 'heading', text);
      else if (text.trim() && !UNDERLINE_RE.test(text) && UNDERLINE_RE.test(lines[i + 1] ?? '')) push(line, text, 'heading', text);
      continue;
    }
    if ((m = SQL_DEF_RE.exec(text))) push(line, m[2].replace(/[\x22\x60]/g, ''), m[1].toLowerCase(), text);
    else if ((m = DEF_RE.exec(text))) push(line, m[2], DEF_KIND[m[1]] ?? 'function', text);
    else if (CONFIG_EXT.has(ext) && (m = SECTION_RE.exec(text))) push(line, m[1], 'section', text);
    else if (CONFIG_EXT.has(ext) && (m = KEY_RE.exec(text))) push(line, m[1], 'key', text);
    else if (SHELL_EXT.has(ext) && (m = SHELL_FN_RE.exec(text))) push(line, m[1], 'function', text);
  }
  return out;
}
// [SCOPE 162 / T005] END

// [SCOPE 162 / T005] BEGIN — Proof: a stack is Confirmed only when all of its fixtures pass
/**
 * Run one proof fixture through the profile reader with nothing proven.
 * Returns { name, lang, passed, missing[] }; `missing` names each expected entry or link not found.
 */
export function proveSymbolStack(fixture) {
  const run = buildOtherEntries({ sources: new Map(Object.entries(fixture.files)), proven: new Set() });
  const byKey = new Map();
  for (const [p, list] of run.files) for (const e of list) byKey.set(`${p}#${e.name}`, e);
  const missing = [];
  for (const x of fixture.entries) {
    const e = byKey.get(`${x.path}#${x.name}`);
    if (!e || e.kind !== x.kind || e.line !== x.line) missing.push(`entry ${x.path}#${x.name} (${x.kind}, line ${x.line})`);
  }
  for (const x of fixture.edges) {
    const from = byKey.get(x.from);
    const to = byKey.get(x.to);
    if (!from || !to || !from.edges.some((g) => g.kind === x.kind && g.to === to.id)) missing.push(`edge ${x.from} ${x.kind} ${x.to}`);
  }
  return { name: fixture.name, lang: fixture.lang, passed: missing.length === 0, missing };
}

let provenCache = null;

/** Profile langs whose proof fixtures all pass. Computed once per process. */
export function provenSymbolStacks() {
  if (!provenCache) {
    const failed = new Set();
    const langs = new Set();
    for (const fx of stackFixtures) {
      langs.add(fx.lang);
      if (!proveSymbolStack(fx).passed) failed.add(fx.lang);
    }
    provenCache = new Set([...langs].filter((l) => !failed.has(l)));
  }
  return new Set(provenCache);
}
// [SCOPE 162 / T005] END

// [SCOPE 162 / T005] BEGIN — Other-stack symbols: read a project on disk
/**
 * Code entries for the non-JS/TS files of a project on disk. Secret-looking and oversized files
 * are skipped before they are opened.
 */
export function indexOtherFiles(root, files, { proven, fencesAt, known = [] } = {}) {
  const sources = new Map();
  for (const f of files.map(norm)) {
    if (isTsFile(f) || isSecretPath(f)) continue;
    try {
      const full = join(root, f);
      if (statSync(full).size > GENERIC_MAX_BYTES) continue;
      sources.set(f, readFileSync(full, 'utf8'));
    } catch {
      /* unreadable: skipped */
    }
  }
  return buildOtherEntries({ sources, known, ...(proven ? { proven } : {}), ...(fencesAt ? { fencesAt } : {}) });
}
// [SCOPE 162 / T005] END
