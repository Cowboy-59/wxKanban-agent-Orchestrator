// Project Reference JS/TS symbols (SCOPE-162 / SPEC-162 FR-002).
//
// Every declaration (function, class, method, interface, type, enum, top-level const) becomes a
// code entry: name, kind, path, line and signature line, never a body. Calls and
// extends/implements become edges between entries.
//
// The project's own TypeScript parses each file, syntax only, through the Change Impact engine's
// `loadTypeScript` (no type checker, no program). An edge is Confirmed when it resolves exactly:
// to a declaration in the same file, or through an import binding whose specifier is in the
// facts-cache import map (`.wxai/impact-index/facts.json`) and resolves, with the engine's own
// resolver, to a file that declares the imported name. Any other edge is Likely, matched by name.
// When TypeScript cannot load, a line-based fallback finds the same declarations and every entry
// and edge it makes is Likely.
//
// Plain .mjs with no dependency: the kit ships without node_modules.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadTypeScript } from '../../impact/lib/exports.mjs';
import { createResolver, norm, SOURCE_EXT } from '../../impact/lib/graph.mjs';
import { loadAliases } from '../../impact/lib/aliases.mjs';
import { makeCodeEntry, readCodeFacts } from './store.mjs';
import { fencesAtFor } from './fences.mjs';

// [SCOPE 162 / T004] BEGIN — JS/TS symbols: shared shapes and limits
/** Files this extractor reads. */
export const TS_EXT = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];
/** A name matching more candidates than this is too ambiguous to link by name. */
export const MAX_NAME_CANDIDATES = 5;
const SIGNATURE_MAX = 240;
const CALL_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'typeof', 'super', 'import', 'await',
  'constructor', 'new', 'delete', 'void', 'in', 'of', 'do', 'else', 'with', 'yield', 'get', 'set', 'async',
]);

export const isTsFile = (path) => TS_EXT.some((e) => path.toLowerCase().endsWith(e));

const signatureOf = (lines, line) => (lines[line - 1] ?? '').trim().slice(0, SIGNATURE_MAX);

/** A declaration: { name, short, kind, line, signature, exported, isDefault, parent }. */
function decl(lines, { name, kind, line, exported = false, isDefault = false, parent = null }) {
  return { name: parent ? `${parent}.${name}` : name, short: name, kind, line, signature: signatureOf(lines, line), exported, isDefault, parent };
}
// [SCOPE 162 / T004] END

// [SCOPE 162 / T004] BEGIN — JS/TS symbols: TypeScript syntax-only parse
function modifiersOf(node, ts) {
  return (ts.canHaveModifiers?.(node) ? ts.getModifiers(node) : node.modifiers) ?? [];
}

function calleeOf(expr, ts) {
  if (ts.isIdentifier(expr)) return { name: expr.text, member: false, ns: null };
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.name)) {
    const ns = ts.isIdentifier(expr.expression) ? expr.expression.text : expr.expression.kind === ts.SyntaxKind.ThisKeyword ? 'this' : null;
    return { name: expr.name.text, member: true, ns };
  }
  return null;
}

/**
 * Parse one file with TypeScript. Returns { precise: true, decls, refs, imports } where refs are
 * [{ from, name, member, ns, kind, line }] (from = the declaring entry's name) and imports maps
 * each local binding to { imported, spec } (`default`, `*` or the exported name).
 */
export function parseWithTypeScript(src, path, ts) {
  const sf = ts.createSourceFile(path, src, ts.ScriptTarget.Latest, true);
  const lines = src.split(/\r?\n/);
  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const decls = [];
  const refs = [];
  const imports = new Map();

  const calls = (node, from) => {
    const visit = (n) => {
      if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
        const c = calleeOf(n.expression, ts);
        if (c) refs.push({ from, ...c, kind: 'calls', line: lineOf(n) });
      }
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(node, visit);
  };
  const heritage = (node, from) => {
    for (const clause of node.heritageClauses ?? []) {
      const kind = clause.token === ts.SyntaxKind.ImplementsKeyword ? 'implements' : 'extends';
      for (const t of clause.types) {
        const c = calleeOf(t.expression, ts);
        if (c) refs.push({ from, name: c.name, member: false, ns: c.member ? c.ns : null, kind, line: lineOf(t) });
      }
    }
  };

  for (const st of sf.statements) {
    const mods = modifiersOf(st, ts);
    const exported = mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    const isDefault = mods.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
    const line = lineOf(st);
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const spec = st.moduleSpecifier.text;
      const clause = st.importClause;
      if (clause?.name) imports.set(clause.name.text, { imported: 'default', spec });
      const nb = clause?.namedBindings;
      if (nb && ts.isNamespaceImport(nb)) imports.set(nb.name.text, { imported: '*', spec });
      else if (nb) for (const el of nb.elements) imports.set(el.name.text, { imported: el.propertyName?.text ?? el.name.text, spec });
    } else if (ts.isFunctionDeclaration(st)) {
      const d = decl(lines, { name: st.name?.text ?? 'default', kind: 'function', line, exported, isDefault });
      decls.push(d);
      calls(st, d.name);
    } else if (ts.isClassDeclaration(st)) {
      const d = decl(lines, { name: st.name?.text ?? 'default', kind: 'class', line, exported, isDefault });
      decls.push(d);
      heritage(st, d.name);
      for (const m of st.members) {
        if (ts.isMethodDeclaration(m) && m.name && ts.isIdentifier(m.name)) {
          const md = decl(lines, { name: m.name.text, kind: 'method', line: lineOf(m), parent: d.name });
          decls.push(md);
          calls(m, md.name);
        } else {
          calls(m, d.name);
        }
      }
    } else if (ts.isInterfaceDeclaration(st)) {
      const d = decl(lines, { name: st.name.text, kind: 'interface', line, exported });
      decls.push(d);
      heritage(st, d.name);
    } else if (ts.isTypeAliasDeclaration(st)) {
      decls.push(decl(lines, { name: st.name.text, kind: 'type', line, exported }));
    } else if (ts.isEnumDeclaration(st)) {
      decls.push(decl(lines, { name: st.name.text, kind: 'enum', line, exported }));
    } else if (ts.isVariableStatement(st)) {
      const isConst = (st.declarationList.flags & ts.NodeFlags.Const) !== 0;
      for (const v of st.declarationList.declarations) {
        if (!ts.isIdentifier(v.name)) continue;
        const fn = v.initializer && (ts.isArrowFunction(v.initializer) || ts.isFunctionExpression(v.initializer));
        const d = decl(lines, { name: v.name.text, kind: fn ? 'function' : isConst ? 'const' : 'variable', line: lineOf(v), exported });
        decls.push(d);
        if (v.initializer) calls(v, d.name);
      }
    }
  }
  return { precise: true, decls, refs, imports };
}
// [SCOPE 162 / T004] END

// [SCOPE 162 / T004] BEGIN — JS/TS symbols: line-based fallback when TypeScript cannot load
const TOP_RES = [
  { re: /^export\s+default\s+(?:async\s+)?function\*?\s*([A-Za-z_$][\w$]*)?/, kind: 'function', isDefault: true },
  { re: /^(?:export\s+)?(?:declare\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/, kind: 'function' },
  { re: /^export\s+default\s+(?:abstract\s+)?class\s*([A-Za-z_$][\w$]*)?/, kind: 'class', isDefault: true },
  { re: /^(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: 'class' },
  { re: /^(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/, kind: 'interface' },
  { re: /^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*=/, kind: 'type' },
  { re: /^(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/, kind: 'enum' },
  { re: /^(?:export\s+)?(?:declare\s+)?(const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=\s*(.*)$/, kind: 'variable' },
];
const METHOD_RE = /^\s+(?:(?:public|private|protected|static|async|override|readonly|abstract)\s+)*\*?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)?[^;]*\x7b/;
const CALL_RE = /(?:\b(this|[A-Za-z_$][\w$]*)\s*\.\s*)?\b([A-Za-z_$][\w$]*)\s*\(/g;
const IMPORT_LINE_RE = /^\s*import\s+(?:type\s+)?([\s\S]*?)\s+from\s+[\x27\x22]([^\x27\x22]+)[\x27\x22]/;

/** Code on one line with strings and line comments blanked, so braces and calls in them never count. */
function codeOf(line) {
  return line
    .replace(/\x27(?:\\.|[^\x27\\])*\x27|\x22(?:\\.|[^\x22\\])*\x22|\x60(?:\\.|[^\x60\\])*\x60/g, '""')
    .replace(/\x2f\x2f.*$/, '');
}

function importsOfLine(line, imports) {
  const m = IMPORT_LINE_RE.exec(line);
  if (!m) return;
  const clause = m[1].trim();
  const spec = m[2];
  const ns = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/)?.[1];
  if (ns) imports.set(ns, { imported: '*', spec });
  const def = clause.match(/^([A-Za-z_$][\w$]*)/)?.[1];
  if (def && def !== 'type') imports.set(def, { imported: 'default', spec });
  const named = clause.match(/\x7b([^\x7d]*)\x7d/)?.[1] ?? '';
  for (const part of named.split(',')) {
    const [orig, alias] = part.replace(/^\s*type\s+/, '').trim().split(/\s+as\s+/).map((x) => x.trim());
    if (orig) imports.set(alias || orig, { imported: orig, spec });
  }
}

/** Parse one file without TypeScript. Same shape as parseWithTypeScript, with precise: false. */
export function parseWithRegex(src) {
  const lines = src.split(/\r?\n/);
  const decls = [];
  const refs = [];
  const imports = new Map();
  const stack = []; // { d, depth, isClass }
  let depth = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const code = codeOf(raw);
    const lineNo = i + 1;
    importsOfLine(raw, imports);
    let found = null;
    const top = stack[stack.length - 1];
    if (depth === 0) {
      for (const p of TOP_RES) {
        const m = p.re.exec(code);
        if (!m) continue;
        const exported = /^export\b/.test(code);
        if (p.kind === 'variable') {
          const fn = /^(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]*)?=>|[A-Za-z_$][\w$]*\s*=>)/.test(m[3].trim());
          found = decl(lines, { name: m[2], kind: fn ? 'function' : m[1] === 'const' ? 'const' : 'variable', line: lineNo, exported });
        } else {
          found = decl(lines, { name: m[1] ?? 'default', kind: p.kind, line: lineNo, exported, isDefault: Boolean(p.isDefault) });
        }
        break;
      }
      if (found && (found.kind === 'class' || found.kind === 'interface')) {
        const ext = /\bextends\s+([\w$.,\s]+?)(?=\s+implements\b|\s*\x7b|$)/.exec(code)?.[1] ?? '';
        const impl = /\bimplements\s+([\w$.,\s]+?)(?=\s*\x7b|$)/.exec(code)?.[1] ?? '';
        for (const n of ext.split(',').map((x) => x.trim().split('.').pop()).filter(Boolean)) refs.push({ from: found.name, name: n, member: false, ns: null, kind: 'extends', line: lineNo });
        for (const n of impl.split(',').map((x) => x.trim().split('.').pop()).filter(Boolean)) refs.push({ from: found.name, name: n, member: false, ns: null, kind: 'implements', line: lineNo });
      }
    } else if (top?.isClass && depth === top.depth + 1) {
      const m = METHOD_RE.exec(code);
      if (m && !CALL_KEYWORDS.has(m[1])) found = decl(lines, { name: m[1], kind: 'method', line: lineNo, parent: top.d.name });
    }
    if (found) {
      decls.push(found);
      stack.push({ d: found, depth, isClass: found.kind === 'class' });
    }
    const owner = stack[stack.length - 1]?.d;
    if (owner) {
      CALL_RE.lastIndex = 0;
      let m;
      while ((m = CALL_RE.exec(code)) !== null) {
        const [, ns, name] = m;
        if (CALL_KEYWORDS.has(name) || (found && name === found.short)) continue;
        if (ns && CALL_KEYWORDS.has(ns) && ns !== 'this') continue;
        // A class or interface line names only its heritage, already recorded.
        if (found && (found.kind === 'class' || found.kind === 'interface')) continue;
        refs.push({ from: owner.name, name, member: Boolean(ns), ns: ns ?? null, kind: 'calls', line: lineNo });
      }
    }
    for (const ch of code) {
      if (ch === '{') depth++;
      else if (ch === '}') depth = Math.max(0, depth - 1);
    }
    while (stack.length && depth <= stack[stack.length - 1].depth) stack.pop();
  }
  return { precise: false, decls, refs, imports };
}
// [SCOPE 162 / T004] END

// [SCOPE 162 / T004] BEGIN — JS/TS symbols: resolve edges and build code entries
// MODIFIED-BY: [SCOPE 162 / T006] — fence labels from the source by default (SPEC-162 FR-004)
// MODIFIED-BY: [SCOPE 162 / T007] — `known` entries of unchanged files resolve edges on refresh (SPEC-162 FR-007)
export const entryIdOf = (path, d) => `code:${path}:${d.line}:${d.name}`;

/** Parse one file: TypeScript when given, the line fallback otherwise. */
export function parseTsSymbols(src, path, ts) {
  if (ts) {
    try {
      return parseWithTypeScript(src, path, ts);
    } catch {
      /* a file TypeScript cannot parse still gets the fallback */
    }
  }
  return parseWithRegex(src);
}

/**
 * Code entries for a set of JS/TS sources.
 *   sources:      Map(path -> text), repo-relative paths
 *   ts:           the TypeScript module, or null for the fallback (every label Likely)
 *   facts:        the facts cache, Map(path -> { f: { imports } }) (readCodeFacts)
 *   aliases:      path aliases for the resolver (loadAliases)
 *   fencesAt:     (path, src) => (line) => fence labels; T006 supplies the real one
 *   known:        code entries of JS/TS files NOT in `sources` (an incremental refresh): edges
 *                 from `sources` may land on them; they are treated as exported, and get no entries
 * Returns { parser: 'typescript' | 'regex', files: Map(path -> entries[]) }.
 */
export function buildTsEntries({ sources, ts = null, facts = new Map(), aliases = [], fencesAt = fencesAtFor, known = [] }) {
  const paths = [...sources.keys()].map(norm);
  const own = new Set(paths);
  const knownPaths = new Set(known.map((e) => e.path).filter((p) => !own.has(p)));
  const resolve = createResolver(new Set([...paths, ...knownPaths]), [...new Set([...SOURCE_EXT, ...TS_EXT])], aliases);
  const parsed = new Map();
  for (const [p, src] of sources) parsed.set(norm(p), parseTsSymbols(src, norm(p), ts));
  const knownByFile = new Map(); // known path -> decls, never re-emitted as entries
  for (const e of known) {
    if (!knownPaths.has(e.path)) continue;
    const dot = e.kind === 'method' ? e.name.lastIndexOf('.') : -1;
    const d = { name: e.name, short: dot > 0 ? e.name.slice(dot + 1) : e.name, kind: e.kind, line: e.line, signature: e.signature, exported: true, isDefault: false, parent: dot > 0 ? e.name.slice(0, dot) : null };
    if (!knownByFile.has(e.path)) knownByFile.set(e.path, []);
    knownByFile.get(e.path).push(d);
  }

  const topByFile = new Map(); // path -> Map(short -> decl)
  const defaultByFile = new Map();
  const topByName = new Map(); // short -> [{ path, d }]
  const methodsByName = new Map();
  for (const [p, r] of [...parsed, ...[...knownByFile].map(([kp, decls]) => [kp, { decls }])]) {
    const top = new Map();
    for (const d of r.decls) {
      if (d.parent) {
        if (!methodsByName.has(d.short)) methodsByName.set(d.short, []);
        methodsByName.get(d.short).push({ path: p, d });
        continue;
      }
      top.set(d.short, d);
      if (d.isDefault) defaultByFile.set(p, d);
      if (!topByName.has(d.short)) topByName.set(d.short, []);
      topByName.get(d.short).push({ path: p, d });
    }
    topByFile.set(p, top);
  }

  // Confirmed only through the facts-cache import map: the specifier must be one the facts cache
  // records for this file (when the cache knows the file), and must resolve to a declaring file.
  const viaImport = (from, binding, name) => {
    const known = facts.get(from)?.f?.imports;
    if (Array.isArray(known) && !known.includes(binding.spec)) return null;
    const target = resolve(from, binding.spec);
    if (!target) return null;
    const d = name === 'default' ? defaultByFile.get(target) : topByFile.get(target)?.get(name);
    return d && (d.exported || d.isDefault) ? { path: target, d } : null;
  };
  const byName = (map, name) => {
    const all = map.get(name) ?? [];
    return all.length <= MAX_NAME_CANDIDATES ? all : [];
  };

  const files = new Map();
  for (const [p, r] of parsed) {
    const confirmed = r.precise;
    const edges = new Map(); // from name -> Map(key -> edge)
    const add = (fromName, to, kind, label) => {
      if (to.path === p && to.d.name === fromName) return;
      if (!edges.has(fromName)) edges.set(fromName, new Map());
      const key = `${kind}|${entryIdOf(to.path, to.d)}`;
      const prev = edges.get(fromName).get(key);
      if (!prev || (prev.label === 'Likely' && label === 'Confirmed')) edges.get(fromName).set(key, { to: entryIdOf(to.path, to.d), kind, label });
    };
    const own = topByFile.get(p);
    for (const ref of r.refs) {
      const exact = [];
      let loose = [];
      if (ref.member) {
        const binding = ref.ns ? r.imports.get(ref.ns) : null;
        if (binding?.imported === '*') {
          const hit = viaImport(p, binding, ref.name);
          if (hit) exact.push(hit);
        } else if (ref.ns === 'this') {
          const cls = r.decls.find((d) => d.name === ref.from)?.parent ?? ref.from;
          const m = r.decls.find((d) => d.parent === cls && d.short === ref.name);
          if (m) exact.push({ path: p, d: m });
        }
        if (!exact.length) loose = byName(methodsByName, ref.name);
      } else {
        const local = own?.get(ref.name);
        const binding = r.imports.get(ref.name);
        if (local) exact.push({ path: p, d: local });
        else if (binding && binding.imported !== '*') {
          const hit = viaImport(p, binding, binding.imported);
          if (hit) exact.push(hit);
        }
        if (!exact.length) loose = byName(topByName, ref.name).filter((c) => !(c.path === p && c.d.name === ref.from));
      }
      for (const t of exact) add(ref.from, t, ref.kind, confirmed ? 'Confirmed' : 'Likely');
      for (const t of loose) add(ref.from, t, ref.kind, 'Likely');
    }
    const src = sources.get(p) ?? sources.get(p.replace(/\//g, '\\')) ?? '';
    const labelsAt = fencesAt(p, src);
    files.set(
      p,
      r.decls.map((d) =>
        makeCodeEntry({
          path: p,
          line: d.line,
          name: d.name,
          kind: d.kind,
          signature: d.signature,
          label: confirmed ? 'Confirmed' : 'Likely',
          fences: labelsAt(d.line),
          edges: [...(edges.get(d.name)?.values() ?? [])],
        }),
      ),
    );
  }
  return { parser: ts ? 'typescript' : 'regex', files };
}

/**
 * Code entries for JS/TS files of a project on disk. `loadTs` is the TypeScript loader (the
 * engine's `loadTypeScript`); pass one that returns null to force the fallback.
 */
export function indexTsFiles(root, files, { loadTs = loadTypeScript, facts = readCodeFacts(root), fencesAt, known = [] } = {}) {
  const sources = new Map();
  for (const f of files.map(norm).filter(isTsFile)) {
    try {
      sources.set(f, readFileSync(join(root, f), 'utf8'));
    } catch {
      /* unreadable: skipped */
    }
  }
  let aliases = [];
  try {
    aliases = loadAliases(root);
  } catch {
    /* no tsconfig or vite config: relative imports still resolve */
  }
  return buildTsEntries({ sources, ts: loadTs(root), facts, aliases, known, ...(fencesAt ? { fencesAt } : {}) });
}
// [SCOPE 162 / T004] END
