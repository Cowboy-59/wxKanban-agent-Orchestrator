// Context Engine: one digest per area of the area map (SCOPE-093 FR-023), added on the first touch.
//
// No model call. It says where things are: the area's folders with their files, the files most used
// inside the area and what they export, its tables, its scopes and features. A reader who needs more
// opens the file. It is kept like a scope digest: in the repo's engine folder, with the fingerprint of
// its sources in its name, so a changed source gives a new digest and a stale one is never read.

import { createHash } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { areaOf, isSource, readSource, trackedFiles } from './area-map.mjs';
import { MAX_DIGEST, storeDigest } from './scope-digest.mjs';

// [SCOPE 093 / T026] BEGIN — limits
// 1,500 tokens, counted as in a scope digest, whose limit is 4,000.
export const MAX_AREA_DIGEST = (MAX_DIGEST / 4_000) * 1_500;
// Raise it when the digest's layout changes: old digests are then rebuilt.
const LAYOUT = 1;
const MAX_SCOPES = 30;
const EXTENSION = /\.[a-z0-9]+$/i;
// Each step is a smaller digest: characters of file names per folder, most-used files, characters of table names, folders.
const STEPS = [[2_000, 12, 900, 60], [1_000, 12, 700, 60], [500, 10, 500, 50], [250, 10, 400, 40], [120, 8, 300, 30], [60, 6, 200, 25], [0, 5, 150, 20], [0, 3, 0, 8]];
// [SCOPE 093 / T026] END

// [SCOPE 093 / T026] BEGIN — what the sources say: names exported, tables declared, how often a file is imported in the area
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](\.[^"'\n]+)["']/g;
const EXPORT = /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm;
const TABLE = /(?:\b(?:pg|mysql|sqlite)Table\s*\(\s*["'`]|\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?["`]?|__tablename__\s*=\s*["'])([A-Za-z_]\w*)/gi;
const found = (text, pattern) => [...text.matchAll(pattern)].map((m) => m[1]);

function mostUsed(sources) {
  const stems = new Map(sources.map((s) => [s.path.replace(EXTENSION, ''), s]));
  const uses = new Map();
  for (const { path, text } of sources) {
    for (const target of new Set(found(text, IMPORT))) {
      const stem = new URL(encodeURI(target), `file:///${encodeURI(path)}`).pathname.slice(1);
      const hit = stems.get(decodeURI(stem)) ?? stems.get(decodeURI(stem).replace(EXTENSION, '')) ?? stems.get(`${decodeURI(stem)}/index`);
      if (hit && hit.path !== path) uses.set(hit, (uses.get(hit) ?? 0) + 1);
    }
  }
  return [...uses].filter(([, n]) => n > 1).sort(([a, n], [b, m]) => m - n || (a.path < b.path ? -1 : 1)).map(([s, n]) => ({ path: s.path, uses: n, exports: [...new Set(found(s.text, EXPORT))] }));
}
// [SCOPE 093 / T026] END

// [SCOPE 093 / T026] BEGIN — lay the digest out, with the longest lists that fit
function names(list, max) {
  const shown = [];
  let length = 0;
  for (const name of list) {
    length += name.length + 2;
    if (length > max) break;
    shown.push(name);
  }
  const left = list.length - shown.length;
  return `${shown.join(', ')}${left && shown.length ? `, and ${left} more` : ''}`;
}

function layOut(area, fingerprint, files, sources) {
  const folders = new Map();
  for (const f of files) folders.set(dirname(f), [...(folders.get(dirname(f)) ?? []), basename(f)]);
  const sorted = [...folders].sort(([a, x], [b, y]) => y.length - x.length || (a < b ? -1 : 1));
  const used = mostUsed(sources);
  const tables = area.layer !== 'database' ? [] : [...new Set(sources.flatMap((s) => found(s.text, TABLE)))].sort();
  const scopes = [...area.scopes].slice(-MAX_SCOPES);
  const write = ([perFolder, top, perTable, most]) => {
    const shown = sorted.slice(0, most).sort(([a], [b]) => (a < b ? -1 : 1));
    return [
      `# Area ${area.name} (${area.layer})`,
      `Digest ${fingerprint}, built by a script from ${files.length} tracked files. It says where things are; open a file before you rely on what is in it.`,
      `Folders: ${names(area.folders, 600)}`,
      ...(scopes.length ? [`Scopes with code here${area.scopes.length > scopes.length ? ` (newest ${scopes.length} of ${area.scopes.length})` : ''}: ${scopes.join(', ')}`] : []),
      ...(area.features?.length ? [`Features: ${names(area.features, 400)}`] : []),
      ...(used.length ? ['', 'Most imported inside the area:', ...used.slice(0, top).map((u) => `- ${u.path} (${u.uses})${u.exports.length ? `: ${names(u.exports, 90)}` : ''}`)] : []),
      ...(tables.length && perTable ? ['', `Tables (${tables.length}): ${names(tables, perTable)}`] : []),
      '',
      'Files by folder:',
      ...shown.map(([dir, list]) => {
        const line = names(list, perFolder);
        return `- ${dir}/ (${list.length})${line ? `: ${line}` : ''}`;
      }),
      ...(sorted.length > shown.length ? [`- ${sorted.length - shown.length} smaller folders are not listed`] : []),
    ].join('\n') + '\n';
  };
  for (const step of STEPS) if (write(step).length <= MAX_AREA_DIGEST) return write(step);
  const end = '\n- The rest is not listed.\n';
  return write(STEPS.at(-1)).slice(0, MAX_AREA_DIGEST - end.length).replace(/\n[^\n]*$/, '') + end;
}
// [SCOPE 093 / T026] END

// [SCOPE 093 / T026] BEGIN — build an area's digest, or give back the one already built from the same sources
export function buildAreaDigest(root, map, name, env = process.env) {
  const area = map.areas.find((a) => a.name === name);
  if (!area) throw new Error(`area digest: the area map has no area "${name}"; it has ${map.areas.map((a) => a.name).join(', ')}`);
  const files = trackedFiles(root, area.folders).filter((f) => areaOf(map, f) === area);
  const sources = files.filter(isSource).map((path) => ({ path, text: readSource(root, path) }));
  const hash = createHash('sha256').update(JSON.stringify([LAYOUT, area, files]));
  for (const s of sources) hash.update('\0').update(s.text);
  const fingerprint = hash.digest('hex').slice(0, 16);
  return storeDigest(root, `area-${name}`, fingerprint, () => layOut(area, fingerprint, files, sources), env);
}
// [SCOPE 093 / T026] END
