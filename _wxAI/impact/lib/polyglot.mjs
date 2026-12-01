// Links for files the engine reads through a language profile (SCOPE-137 FR-005).
//
// Every link here is Likely: profiles match text, they do not resolve symbols.
// What they find still matters — a Python handler change reaching the React
// screen that calls it, or two Ruby models sharing a table — and saying "Likely"
// is honest where saying nothing would read as "nothing affected".

import { basename, extname } from 'node:path';
import { profileFor } from './profiles.mjs';
import { urlMatchesRoute } from './routes.mjs';

// [SCOPE 137 / T007] BEGIN — Profile-read facts for one file (pure; cached per file)
function collect(res, src, group = 1) {
  const out = new Set();
  for (const re of res) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(src)) !== null) if (m[group]) out.add(m[group]);
  }
  return [...out];
}

/** Facts for a non-JS file: { lang, imports, routes: [[METHOD, path]], w, r, env }, or null. */
// MODIFIED-BY: [SCOPE 137 / T015] — joins class-level route bases to method routes
export function extractPolyglot(src, file) {
  const p = profileFor(file);
  if (!p) return null;
  const clean = (raw) => raw.replace(/\{(\w+)(?::[^}]*)?\}/g, ':$1').replace(/\/+/g, '/');
  const bases = [];
  const declared = [];
  for (const { re, method, path, prefix, base } of p.routes) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(src)) !== null) {
      if (base) bases.push({ path: m[path], mode: base });
      else declared.push({ method: method ? m[method].toUpperCase() : 'ANY', path: m[path], prefix: prefix ?? '' });
    }
  }
  const routes = bases.map((b) => ['ANY', clean('/' + b.path.replace(/^~?\//, ''))]);
  for (const d of declared) {
    const absolute = /^~?\//.test(d.path);
    const joinTo = bases.filter((b) => b.mode === 'always' || !absolute);
    if (!joinTo.length) routes.push([d.method, clean(d.prefix + d.path.replace(/^~?\/?/, '/'))]);
    for (const b of joinTo) routes.push([d.method, clean(`/${b.path.replace(/^~?\//, '')}/${d.path.replace(/^~?\//, '')}`.replace(/\/$/, '') || '/')]);
  }
  return {
    lang: p.lang,
    imports: collect(p.imports, src),
    routes,
    w: collect(p.dataWrite, src).map((x) => x.toLowerCase()),
    r: collect(p.dataRead, src).map((x) => x.toLowerCase()),
    env: collect(p.env, src),
  };
}
// [SCOPE 137 / T007] END

// [SCOPE 137 / T007] BEGIN — Profile-read links for a change set (all Likely)
// MODIFIED-BY: [SCOPE 137 / T015] — each link names its profile, so a proven profile can be labeled Confirmed
const moduleName = (file) => basename(file, extname(file)).toLowerCase();
const lastSegment = (token) => token.split(/[./\\:]/).filter(Boolean).pop()?.toLowerCase() ?? '';

/**
 * Links reached from changed files that a profile reads:
 *  - imports: a file importing a module whose last segment is the changed file's name
 *  - routes: a JS client URL matching a route the changed file declares
 *  - data: a file reading or writing a table or model the changed file writes
 * Env vars are fed to the named-string links instead (see change-impact.mjs).
 */
export function polyglotLinks({ changedFiles, facts, clientUrls }) {
  const links = [];
  const seen = new Set();
  const push = (l) => {
    const k = `${l.type}|${l.from}|${l.to}|${l.via}`;
    if (!seen.has(k)) {
      seen.add(k);
      links.push(l);
    }
  };
  const poly = [...facts].filter(([, f]) => f?.poly).map(([file, f]) => [file, f.poly]);
  for (const changed of changedFiles) {
    const mine = facts.get(changed)?.poly;
    if (!mine) continue;
    const name = moduleName(changed);
    for (const [file, f] of poly) {
      if (file === changed) continue;
      if (f.imports.some((t) => lastSegment(t) === name)) {
        push({ type: 'import', direction: 'dependent', from: changed, to: file, via: `imports ${name} (${f.lang} profile)`, profile: mine.lang, confidence: 'Likely' });
      }
      const shared = mine.w.filter((t) => f.r.includes(t) || f.w.includes(t));
      if (shared.length) {
        push({ type: 'table', direction: 'dependent', from: changed, to: file, via: `table:${shared[0]}`, access: f.w.includes(shared[0]) ? 'write' : 'read', confidence: 'Likely', why: `writes ${shared.join(', ')}`, profile: mine.lang });
      }
    }
    for (const [method, path] of mine.routes) {
      for (const [clientFile, urls] of clientUrls) {
        if (urls.some((u) => urlMatchesRoute(u, path))) {
          push({ type: 'url-route', direction: 'dependent', from: changed, to: clientFile, via: `route:${method} ${path} (${mine.lang} profile)`, profile: mine.lang, confidence: 'Likely' });
        }
      }
    }
  }
  return links;
}
// [SCOPE 137 / T007] END

// [SCOPE 137 / T007] BEGIN — Generic text fallback for files no parser or profile reads (FR-004)
/**
 * The last resort, so an unreadable change is never reported as "0 affected":
 * every source file that mentions the changed file's name as a whole word is a
 * Likely dependent. Coarse on purpose — it is labeled as a text match.
 */
export function textFallbackLinks({ changedFiles, readText, files }) {
  const links = [];
  for (const changed of changedFiles) {
    const name = basename(changed, extname(changed));
    if (name.length < 3) continue;
    const escaped = name.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
    const re = new RegExp('\\b' + escaped + '\\b');
    for (const file of files) {
      if (file === changed) continue;
      const src = readText(file);
      if (src && re.test(src)) {
        links.push({ type: 'import', direction: 'dependent', from: changed, to: file, via: `text mention of ${name}`, confidence: 'Likely', fallback: true });
      }
    }
  }
  return links;
}
// [SCOPE 137 / T007] END

// [SCOPE 162 / T005] BEGIN — Profile-read declarations and calls for the Project Reference (SPEC-162 FR-003)
// Reads a profile's `symbols` patterns. Never used for links: the Change Impact engine does not
// call it. Strings and line comments are blanked first, so their text is never a declaration
// or a call; line numbers are kept.
const SYMBOL_CONTAINERS = new Set(['class', 'interface', 'struct', 'structure', 'enum', 'record', 'object', 'trait', 'module']);
const SYMBOL_CALL_SKIP = new Set([
  'if', 'elif', 'elsif', 'else', 'for', 'foreach', 'while', 'until', 'unless', 'switch', 'case', 'catch', 'return', 'def', 'function',
  'func', 'fun', 'fn', 'sub', 'new', 'sizeof', 'typeof', 'nameof', 'lambda', 'using', 'lock', 'when', 'match', 'and', 'or', 'not', 'in',
  'is', 'super', 'this', 'self', 'base', 'me', 'mybase', 'yield', 'await', 'throw', 'raise', 'assert', 'with', 'do', 'then', 'select',
  'call', 'array', 'list', 'isset', 'empty', 'echo', 'require', 'include', 'go', 'defer', 'make', 'class', 'struct', 'interface',
]);
const SYMBOL_DQ = /\x22(?:\\.|[^\x22\\\n])*\x22/g;
const SYMBOL_SQ = /\x27(?:\\.|[^\x27\\\n])*\x27/g;
const SYMBOL_BT = /\x60[^\x60\n]*\x60/g;
const SYMBOL_COMMENT = { hash: /#.*$/, slash: /\x2f\x2f.*$/, php: /(?:\x2f\x2f|#).*$/, vb: /(?:\x27|\bREM\s).*$/i };
const SYMBOL_CALL = /\b([A-Za-z_]\w*)[ \t]*\(/g;

const symbolTail = (t) => t.trim().split(/[.\\:]+/).filter(Boolean).pop() ?? '';

function symbolCommentStyle(lang, lowerFile) {
  if (lowerFile.endsWith('.vb')) return 'vb';
  if (lang === 'python' || lang === 'ruby') return 'hash';
  return lang === 'php' ? 'php' : 'slash';
}

function symbolCode(line, style) {
  let s = line.replace(SYMBOL_DQ, '""');
  if (style !== 'vb') s = s.replace(SYMBOL_SQ, '""').replace(SYMBOL_BT, '""');
  return s.replace(SYMBOL_COMMENT[style], '');
}

/** Base types named after a declaration: `extends A implements B, C`, or a `: A, IB` list. */
function symbolHeritage(rest) {
  let r = (rest ?? '').replace(/\bwhere\b.*$/, '');
  for (let i = 0; i < 6 && /[(<]/.test(r); i++) r = r.replace(/\([^()]*\)/g, '').replace(/<[^<>]*>/g, '');
  const out = { extends: [], implements: [] };
  const kw = /\b(extends|implements)\s+([\w.\\\s,]+?)(?=\s+(?:extends|implements)\b|\s*$)/g;
  let any = false;
  let m;
  while ((m = kw.exec(r)) !== null) {
    any = true;
    for (const n of m[2].split(',')) if (symbolTail(n)) out[m[1]].push(symbolTail(n));
  }
  if (!any && /^\s*:/.test(r)) {
    for (const n of r.replace(/^\s*:/, '').split(',')) {
      const t = symbolTail(n);
      if (t) (/^I[A-Z]/.test(t) ? out.implements : out.extends).push(t);
    }
  }
  return out;
}

/**
 * Declarations and calls in a file a profile reads, or null when no profile has `symbols`.
 * Returns { lang, decls: [{ name, short, kind, line, parent, extends, implements }],
 * calls: [{ fromLine, name, line }] }. A function inside a type is a method named
 * `Type.name`; a call belongs to the nearest declaration above it.
 */
export function extractProfileSymbols(src, file) {
  const p = profileFor(file);
  if (!p?.symbols) return null;
  const lower = file.toLowerCase();
  const style = symbolCommentStyle(p.lang, lower);
  const lines = src.split(/\r?\n/).map((l) => symbolCode(l, style));
  const text = lines.join('\n');
  const starts = [0];
  for (let i = 0; i < lines.length - 1; i++) starts.push(starts[i] + lines[i].length + 1);
  const lineAt = (off) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= off) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };

  const byLine = new Map();
  const heritageLines = [];
  for (const pat of p.symbols) {
    if (pat.ext && !lower.endsWith(pat.ext)) continue;
    pat.re.lastIndex = 0;
    let m;
    while ((m = pat.re.exec(text)) !== null) {
      if (m[0] === '') {
        pat.re.lastIndex++;
        continue;
      }
      const line = lineAt(m.index);
      if (pat.heritageKind) {
        heritageLines.push({ line, kind: m[pat.heritageKind].toLowerCase(), names: m[pat.heritage].split(',').map(symbolTail).filter(Boolean) });
        continue;
      }
      if (byLine.has(line) || !m[pat.name]) continue;
      const h = pat.heritage ? symbolHeritage(m[pat.heritage]) : { extends: [], implements: [] };
      if (pat.extends && m[pat.extends]) h.extends.push(...m[pat.extends].split(',').filter((x) => !x.includes('=')).map(symbolTail).filter(Boolean));
      byLine.set(line, {
        short: m[pat.name],
        kind: pat.kindGroup ? m[pat.kindGroup].toLowerCase() : pat.kind,
        line,
        indent: (m[1] ?? '').length,
        parent: pat.parent ? m[pat.parent] : null,
        ...h,
      });
    }
  }

  const decls = [];
  const stack = [];
  for (const d of [...byLine.values()].sort((a, b) => a.line - b.line)) {
    while (stack.length && stack[stack.length - 1].indent >= d.indent) stack.pop();
    const top = stack[stack.length - 1];
    let kind = d.kind;
    let parent = d.parent;
    if (parent) kind = 'method';
    else if (kind === 'function' && top && SYMBOL_CONTAINERS.has(top.kind)) {
      kind = 'method';
      parent = top.name;
    }
    const out = { name: parent ? `${parent}.${d.short}` : d.short, short: d.short, kind, line: d.line, parent, extends: d.extends, implements: d.implements };
    decls.push(out);
    stack.push({ ...out, indent: d.indent });
  }
  for (const h of heritageLines) {
    const owner = decls.filter((d) => d.line < h.line && SYMBOL_CONTAINERS.has(d.kind)).pop();
    if (owner) owner[h.kind === 'inherits' ? 'extends' : 'implements'].push(...h.names);
  }

  const calls = [];
  const declAt = new Map(decls.map((d) => [d.line, d]));
  let owner = null;
  let next = 0;
  lines.forEach((code, i) => {
    const line = i + 1;
    while (next < decls.length && decls[next].line <= line) owner = decls[next++];
    if (!owner) return;
    const own = declAt.get(line);
    if (own && SYMBOL_CONTAINERS.has(own.kind)) return;
    SYMBOL_CALL.lastIndex = 0;
    let m;
    while ((m = SYMBOL_CALL.exec(code)) !== null) {
      const name = m[1];
      if (SYMBOL_CALL_SKIP.has(name.toLowerCase()) || (own && name === own.short)) continue;
      calls.push({ fromLine: owner.line, name, line });
    }
  });
  return { lang: p.lang, decls, calls };
}
// [SCOPE 162 / T005] END
