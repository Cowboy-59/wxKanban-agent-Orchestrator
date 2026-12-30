// Context Engine: one digest per scope, read in place of its spec, plan and data model (SCOPE-093 FR-022).
//
// No model call. Every section of the source files is one entry: its title, its place (file and line)
// and the start of its text, as much of it as the limit allows for all sections alike. A reader who
// needs more opens the file at that line.
//
// The digest is kept in the repo's engine folder, so every worktree reads one copy. The fingerprint of
// its sources is in its name: a worktree with other sources builds its own and never reads a stale one.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { repoDir, writePrivate } from './paths.mjs';

// [SCOPE 093 / T018] BEGIN — sources and limits
// 4,000 tokens, at 3 characters per token: English Markdown runs at about 4, so this is on the safe side.
export const MAX_DIGEST = 12_000;
const SOURCES = ['spec.md', 'plan.md', 'data-model.md'];
// Raise it when the digest's layout changes: old digests are then rebuilt.
const LAYOUT = 1;
const KEPT = 5;
const EXCERPTS = [600, 450, 350, 250, 180, 120, 80, 40, 0];
// [SCOPE 093 / T018] END

// [SCOPE 093 / T018] BEGIN — the spec folder for "093", "SPEC-093", "SCOPE-093" or a folder name
export function specFolder(root, scope) {
  const names = existsSync(join(root, 'specs')) ? readdirSync(join(root, 'specs'), { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(root, 'specs', e.name, 'spec.md'))).map((e) => e.name) : [];
  const asked = /^(?:(SPEC|SCOPE)-)?(\d{3,4})$/i.exec(scope ?? '');
  const found = names.filter((n) => (asked ? n.startsWith(`${asked[2]}-`) : n === scope));
  if (!found.length) throw new Error('digest: no spec folder with that number or name');
  if (found.length > 1) throw new Error(`digest: more than one spec folder has that number: ${found.join(', ')}; give the folder name`);
  // Scope and spec numbers are two sequences: SCOPE-047 is not what specs/047-... implements.
  if (asked?.[1]?.toUpperCase() === 'SCOPE' && !readFileSync(join(root, 'specs', found[0], 'spec.md'), 'utf8').includes(`SCOPE-${asked[2]}`)) throw new Error(`digest: specs/${found[0]} does not name SCOPE-${asked[2]}; give the number of the spec that implements it`);
  return found[0];
}
// [SCOPE 093 / T018] END

// [SCOPE 093 / T018] BEGIN — the sections of one Markdown file: { level, title, line, text }; code blocks are skipped
function sections(markdown) {
  const out = [];
  let code = null;
  markdown.split('\n').forEach((raw, i) => {
    const mark = /^\s*(```+|~~~+)/.exec(raw)?.[1];
    if (mark && (!code || mark.startsWith(code))) {
      code = code ? null : mark;
      return;
    }
    if (code) return;
    const head = /^(#{1,6})\s+(.+?)\s*#*$/.exec(raw);
    if (head) out.push({ level: head[1].length, title: head[2], line: i + 1, text: '' });
    else if (out.length && raw.trim() && !/^\s*(\|[\s:|-]+\||[-*_]{3,})\s*$/.test(raw)) out.at(-1).text += `${raw.trim()} `;
  });
  return out;
}
// [SCOPE 093 / T018] END

// [SCOPE 093 / T018] BEGIN — lay the sections out, with the longest excerpt and the deepest level that fit
const cut = (text, max) => (text.length <= max ? text.trim() : max ? `${text.slice(0, max).replace(/\s+\S*$/, '')} ...` : '');

function layOut(head, files) {
  const write = (depth, excerpt) =>
    [...head, ...files.flatMap(({ name, parts }) => {
      const shown = parts.filter((p) => p.level <= depth);
      const left = parts.length - shown.length;
      return ['', `## ${name}`, ...shown.map((p) => {
        const text = cut(p.text, excerpt);
        return `- ${name}:${p.line} ${cut(p.title, 160)}${text ? `: ${text}` : ''}`;
      }), ...(left ? [`- ${left} deeper sections are not listed`] : [])];
    })].join('\n') + '\n';
  for (const depth of [6, 3, 2]) for (const excerpt of EXCERPTS) if (write(depth, excerpt).length <= MAX_DIGEST) return write(depth, excerpt);
  const end = '\n- The rest is not listed: open the files.\n';
  return write(2, 0).slice(0, MAX_DIGEST - end.length).replace(/\n[^\n]*$/, '') + end;
}
// [SCOPE 093 / T018] END

// [SCOPE 093 / T026] BEGIN — keep one digest under its fingerprint: written only when it is not there yet; the newest few of its name stay
export function storeDigest(root, stem, fingerprint, write, env = process.env) {
  const dir = join(repoDir(root, env), 'digests');
  const file = join(dir, `${stem}.${fingerprint}.md`);
  const built = !existsSync(file);
  if (built) writePrivate(file, write(), env);
  else {
    const now = new Date();
    utimesSync(file, now, now);
  }
  const old = readdirSync(dir).filter((n) => n.startsWith(`${stem}.`) && n.endsWith('.md') && join(dir, n) !== file).map((n) => ({ n, at: statSync(join(dir, n)).mtimeMs })).sort((a, b) => b.at - a.at);
  for (const { n } of old.slice(KEPT - 1)) rmSync(join(dir, n), { force: true });
  return { file, fingerprint, built };
}
// [SCOPE 093 / T026] END

// [SCOPE 093 / T018] BEGIN — build the digest, or give back the one already built from the same sources
// MODIFIED-BY [SCOPE 093 / T026] — the storing part is shared with the area digests
export function buildScopeDigest(root, scope, env = process.env) {
  const folder = specFolder(root, scope);
  const sources = SOURCES.filter((n) => existsSync(join(root, 'specs', folder, n))).map((name) => ({ name, text: readFileSync(join(root, 'specs', folder, name), 'utf8').replace(/\r\n/g, '\n') }));
  const hash = createHash('sha256').update(JSON.stringify([LAYOUT, folder, sources]));
  const fingerprint = hash.digest('hex').slice(0, 16);
  return storeDigest(root, `scope-${/^\d+/.exec(folder)?.[0] ?? folder}`, fingerprint, () => {
    const missing = SOURCES.filter((n) => !sources.some((s) => s.name === n));
    return layOut([
      `# Digest of specs/${folder}`,
      `Fingerprint ${fingerprint}. Built by a script from ${sources.map((s) => s.name).join(', ')}${missing.length ? ` (none: ${missing.join(', ')})` : ''}.`,
      `Each line: file:line, section title, start of its text. The files are in specs/${folder}/. An entry that ends in "..." is cut: read the file at that line before you rely on it.`,
    ], sources.map((s) => ({ name: s.name, parts: sections(s.text) })));
  }, env);
}
// [SCOPE 093 / T018] END
