// Context Engine: the area map (SCOPE-093 FR-023), one tracked file: .wxai/area-map.json.
//
// Built with no model call from what the project itself holds: its tracked source files, the names of
// its folders, its tables and routes, its code fences (the scopes of an area) and, where there is one,
// the area catalog of SCOPE-084 (the features of an area). Nothing in it is specific to one project.
//
// The map takes effect only while the decision ledger has an owner's entry that names the map file and
// its fingerprint. The fingerprint is worked out from the content each time it is checked, so a changed
// map is not approved, and nothing written in the map itself can approve it.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

// [SCOPE 093 / T024] BEGIN — file names, source kinds and the size from which a part is its own area
export const MAP_FILE = '.wxai/area-map.json';
const CATALOG_FILE = 'src/shared/help/catalog.ts';
const VERSION = 1;
const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|css|scss|sql|py|rb|php|java|kt|cs|go|rs|swift|clw|inc|sh|ps1)$/i;
const MAX_SOURCE = 1024 * 1024;
const SPLIT_FILES = 75;
const AREA_NAME = /^[a-z0-9][a-z0-9-]{0,60}$/;
const NOTE = 'Built by `node _wxAI/engine/cli.mjs build-map`. Not approved by anything in this file: it takes effect only while decisions/ledger.yaml has an entry, approved by the owner, that names this file and this fingerprint.';
// [SCOPE 093 / T024] END

// [SCOPE 093 / T024] BEGIN — what a folder name or a file's content says about its layer
const OUTSIDE = /^(tests?|__tests__|e2e|specs?|docs?|marketing|public|scripts?|tools?|utils?|infra|samples?|examples?|fixtures|bin|dist|build|out|vendor|\.github|\.husky)$/i;
const KIT = /^(_wxAI|\.claude|\.wxai)$/;
const DATABASE = /^(db|database|databases|migrations?|drizzle|prisma)$/i;
const CLIENT = /^(client|frontend|web|webapp|ui|components|pages|views|screens|hooks|styles)$/i;
const SERVER = /^(server|backend|api|routes?|routers?|controllers?|services?|middlewares?|handlers|workers|jobs|ingest)$/i;
const TEST_FOLDER = /(^|\/)(tests?|__tests__|e2e|fixtures)(\/|$)/i;
const TABLE_SIGN = /\b(?:pg|mysql|sqlite)Table\s*\(|\bcreate\s+table\b|__tablename__|\bmodels\.Model\b|\[Table\(/i;
const ROUTE_SIGN = /\b(?:app|router|server|fastify)\.(?:get|post|put|patch|delete|route)\s*\(\s*['"`]|\[Http(?:Get|Post|Put|Patch|Delete)|@(?:Get|Post|Put|Patch|Delete|Request)Mapping\b/;
const VIEW_FILE = /\.(tsx|jsx|vue|svelte|css|scss)$/i;
const FENCE = /^\s*(?:\/\/|#|--|\/\*|\{\/\*|<!--|!)\s*\[SCOPE (\d{3,4}) \/ [^\]]+\] BEGIN\b/gm;
// [SCOPE 093 / T024] END

// [SCOPE 093 / T024] BEGIN — tracked files, as git lists them; the only program the map and the digests start
export function trackedFiles(root, folders = []) {
  const r = spawnSync('git', ['--no-optional-locks', 'ls-files', '-z', '--', ...folders.map((f) => `:(top,literal)${f}`)], { cwd: root, encoding: 'utf8', timeout: 5_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error('area map: git does not list the tracked files of this folder');
  return [...new Set(r.stdout.split('\0').filter(Boolean))].sort();
}

export const isSource = (file) => SOURCE.test(file);

export function readSource(root, file) {
  const size = statSync(join(root, file), { throwIfNoEntry: false })?.size;
  return size === undefined || size > MAX_SOURCE ? '' : readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n');
}
// [SCOPE 093 / T024] END

// [SCOPE 093 / T024] BEGIN — the outermost folder with a package file, for each folder; the project's own package does not count
function packages(root, files) {
  const dirs = files.filter((f) => basename(f) === 'package.json' && dirname(f) !== '.').map(dirname).sort((a, b) => a.length - b.length);
  const outer = dirs.filter((d, i) => !dirs.slice(0, i).some((p) => d.startsWith(`${p}/`)));
  return outer.map((dir) => {
    let ide = false;
    try {
      ide = Boolean(JSON.parse(readSource(root, `${dir}/package.json`)).engines?.vscode);
    } catch {
      /* a damaged package file says nothing */
    }
    return { dir, ide };
  });
}
// [SCOPE 093 / T024] END

// [SCOPE 093 / T024] BEGIN — the layer of one folder: from its path first, then from what most of its files hold
const words = (name) => name.split(/[-_.\s]+/);

function pathLayer(dir, pack) {
  const parts = dir.split('/');
  if (KIT.test(parts[0])) return 'kit';
  if (OUTSIDE.test(parts[0])) return null;
  const unit = [...words(parts[0]), ...(pack ? words(basename(pack.dir)) : [])];
  if (pack?.ide || unit.includes('vscode')) return 'ide';
  if (unit.includes('agent')) return 'agent';
  const own = pack ? [...words(basename(pack.dir)), ...dir.slice(pack.dir.length).split('/')] : parts;
  const side = own.map((p) => (CLIENT.test(p) ? 'client' : SERVER.test(p) ? 'server' : null)).find(Boolean);
  if (side !== 'client' && own.some((p) => DATABASE.test(p))) return 'database';
  return side ?? undefined;
}

function contentLayer(files) {
  const most = (test) => files.filter(test).length * 2 >= files.length;
  if (most((f) => TABLE_SIGN.test(f.text))) return 'database';
  if (most((f) => ROUTE_SIGN.test(f.text))) return 'server';
  return most((f) => VIEW_FILE.test(f.path)) ? 'client' : null;
}
// [SCOPE 093 / T024] END

// [SCOPE 093 / T024] BEGIN — the area of every source folder: Map of folder to { area, layer }, or null for outside
const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

function assign(folders, packs) {
  const found = new Map();
  for (const [dir, files] of folders) {
    const pack = packs.find((p) => dir === p.dir || dir.startsWith(`${p.dir}/`)) ?? null;
    let layer = dir === '.' ? contentLayer(files) : pathLayer(dir, pack);
    if (layer === undefined) layer = TEST_FOLDER.test(dir) ? null : contentLayer(files);
    found.set(dir, { layer, pack });
  }
  // A package of its own is one area, but for its database part; folders in it with no sign go along.
  const taken = new Set(['database', 'server', 'client', 'agent', 'ide', 'kit']);
  for (const pack of packs) {
    const inside = [...found.values()].filter((v) => v.pack === pack);
    const count = (layer) => inside.filter((v) => v.layer === layer).length;
    const layer = count('server') || count('client') ? (count('server') >= count('client') ? 'server' : 'client') : null;
    if (!layer) continue;
    const name = [slug(basename(pack.dir)), slug(pack.dir)].find((n) => AREA_NAME.test(n) && !taken.has(n)) ?? layer;
    taken.add(name);
    for (const v of inside) if (v.layer !== 'database') Object.assign(v, { layer, area: name });
  }
  for (const v of found.values()) if (v.layer) v.area ??= v.layer;
  // A large part of the server or the client is an area of its own: a digest of everything says little.
  for (const layer of ['server', 'client']) {
    const parts = new Map();
    for (const [dir, v] of found) {
      if (v.area !== layer) continue;
      const segments = dir.split('/');
      const at = segments.findIndex((s) => (layer === 'server' ? SERVER : CLIENT).test(s));
      const top = at < 0 ? null : segments.slice(0, at + 2);
      if (!top || top.length < at + 2) continue;
      const key = top.join('/');
      const part = parts.get(key) ?? { name: `${layer}-${slug(top.at(-1))}`, members: [], files: 0 };
      part.members.push(v);
      part.files += folders.get(dir).length;
      parts.set(key, part);
    }
    for (const { name, members, files } of parts.values()) {
      if (files < SPLIT_FILES || taken.has(name) || !AREA_NAME.test(name)) continue;
      taken.add(name);
      for (const v of members) v.area = name;
    }
  }
  return found;
}
// [SCOPE 093 / T024] END

// [SCOPE 093 / T024] BEGIN — name a folder once for everything below it, where all of that is in the same area
function collapse(found) {
  const kids = new Map();
  for (const dir of found.keys()) {
    if (dir === '.') continue;
    for (let d = dir; d !== '.'; d = dirname(d)) {
      const up = dirname(d);
      if (!kids.has(up)) kids.set(up, new Set());
      kids.get(up).add(d);
    }
  }
  const value = (dir) => {
    if (found.has(dir)) return found.get(dir).area ?? null;
    const below = new Set([...(kids.get(dir) ?? [])].map(value));
    return below.size === 1 ? [...below][0] : null;
  };
  const areas = new Map();
  const walk = (dir, inherited) => {
    const own = dir === '.' ? null : value(dir);
    if (own && own !== inherited) areas.set(own, [...(areas.get(own) ?? []), dir]);
    for (const kid of kids.get(dir) ?? []) walk(kid, dir === '.' ? null : own);
  };
  walk('.', null);
  return areas;
}
// [SCOPE 093 / T024] END

// [SCOPE 093 / T024] BEGIN — the catalog's features, and those a file or folder of an area is named after
function catalogFeatures(root) {
  if (!existsSync(join(root, CATALOG_FILE))) return [];
  const text = readSource(root, CATALOG_FILE);
  const list = text.slice(text.search(/HELP_FEATURES\b[^=]*=/));
  return [...new Set([...list.matchAll(/^\s*id:\s*["']([A-Za-z][A-Za-z0-9]*)["']/gm)].map((m) => m[1]))];
}

const flat = (text) => text.toLowerCase().replace(/[^a-z0-9]/g, '');

function featuresOf(paths, features) {
  const names = new Set(paths.flatMap((p) => [...dirname(p).split('/'), basename(p).split('.')[0]]).map(flat));
  return features.filter((id) => [...names].some((n) => n === flat(id) || (id.length >= 5 && n.includes(flat(id))))).sort();
}
// [SCOPE 093 / T024] END

// [SCOPE 093 / T024] BEGIN — build the map: { version, areas, outside }; the rules an area already has are kept
export function buildMap(root) {
  const files = trackedFiles(root).filter((f) => existsSync(join(root, f)));
  const folders = new Map();
  for (const path of files.filter(isSource)) {
    const dir = dirname(path);
    if (!folders.has(dir)) folders.set(dir, []);
    folders.get(dir).push({ path, text: readSource(root, path) });
  }
  const found = assign(folders, packages(root, files));
  const features = catalogFeatures(root);
  const before = readMap(root)?.areas ?? [];
  const areas = [...collapse(found)].map(([name, prefixes]) => {
    const dirs = [...found].filter(([, v]) => v.area === name);
    const inside = dirs.flatMap(([dir]) => folders.get(dir));
    const { layer } = dirs[0][1];
    // A test may hold a fence as test data: it does not make its area part of that scope.
    const fenced = inside.filter((f) => !TEST_FOLDER.test(dirname(f.path)));
    return {
      name,
      layer,
      folders: prefixes.sort(),
      scopes: [...new Set(fenced.flatMap((f) => [...f.text.matchAll(FENCE)].map((m) => m[1])))].sort(),
      features: ['server', 'client'].includes(layer) ? featuresOf(inside.map((f) => f.path), features) : [],
      rules: before.find((a) => a.name === name)?.rules ?? [],
      digest: `digests/area-${name}.<fingerprint>.md`,
    };
  }).sort((a, b) => (a.name < b.name ? -1 : 1));
  return { version: VERSION, areas, outside: [...found].filter(([, v]) => !v.area).map(([dir]) => dir).sort() };
}
// [SCOPE 093 / T024] END

// [SCOPE 093 / T028] BEGIN — put a rule file on an area; a path that first touch would not read is refused here
function addRule(root, map, name, rule) {
  const area = map.areas.find((a) => a.name === name);
  if (!area) throw new Error(`area map: there is no area "${name}"; it has ${map.areas.map((a) => a.name).join(', ')}`);
  const file = resolve(root, rule);
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error(`area map: there is no rule file ${rule}`);
  const path = relative(realpathSync(root), realpathSync(file)).replace(/\\/g, '/');
  if (path.startsWith('..') || isAbsolute(path)) throw new Error(`area map: the rule file ${rule} is outside the project`);
  area.rules = [...new Set([...area.rules, path])].sort();
}
// [SCOPE 093 / T028] END

// [SCOPE 093 / T024] BEGIN — the fingerprint, always from the content; read and write the file
export function mapFingerprint({ version, areas, outside }) {
  return createHash('sha256').update(JSON.stringify([version, areas, outside])).digest('hex').slice(0, 32);
}

const texts = (list) => Array.isArray(list) && list.every((t) => typeof t === 'string');

/** The map as it stands in the file, approved or not; null when there is none or it is damaged. */
export function readMap(root) {
  try {
    const map = JSON.parse(readFileSync(join(root, MAP_FILE), 'utf8'));
    const good = map.version === VERSION && texts(map.outside) && Array.isArray(map.areas) && map.areas.every((a) => AREA_NAME.test(a.name) && texts(a.folders) && texts(a.scopes) && texts(a.rules));
    return good ? map : null;
  } catch {
    return null;
  }
}

// MODIFIED-BY [SCOPE 093 / T028] — takes rules to add: [{ area, rule }]
export function writeMap(root, moves = []) {
  const map = buildMap(root);
  for (const { area, rule } of moves) addRule(root, map, area, rule);
  const fingerprint = mapFingerprint(map);
  const old = readMap(root);
  const changed = !old || old.fingerprint !== fingerprint || mapFingerprint(old) !== fingerprint;
  if (changed) {
    const file = join(root, MAP_FILE);
    const tmp = `${file}.${process.pid}.tmp`;
    mkdirSync(dirname(file), { recursive: true });
    try {
      writeFileSync(tmp, `${JSON.stringify({ note: NOTE, version: map.version, fingerprint, areas: map.areas, outside: map.outside }, null, 2)}\n`);
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  return { ...map, fingerprint, changed };
}
// [SCOPE 093 / T024] END

// [SCOPE 093 / T024] BEGIN — the area a file belongs to: the longest named folder above it decides; null is outside every area
export function areaOf(map, file) {
  const parts = file.split('/');
  if (parts.includes('node_modules')) return null;
  const listed = new Map([...map.outside.map((f) => [f, null]), ...map.areas.flatMap((a) => a.folders.map((f) => [f, a]))]);
  for (let n = parts.length - 1; n > 0; n--) {
    const dir = parts.slice(0, n).join('/');
    if (listed.has(dir)) return listed.get(dir);
  }
  return null;
}
// [SCOPE 093 / T024] END

// [SCOPE 093 / T027] BEGIN — the names of the areas that a helper's start paths are in and that its scope has code in
export function areasFor(map, { paths = [], scope = null }) {
  const number = /\d{3,4}/.exec(scope ?? '')?.[0];
  const byPath = paths.map((p) => areaOf(map, `${p.replace(/\\/g, '/').replace(/\/+$/, '')}/-`)?.name).filter(Boolean);
  return [...new Set([...byPath, ...map.areas.filter((a) => number && a.scopes.includes(number)).map((a) => a.name)])];
}
// [SCOPE 093 / T027] END

// [SCOPE 093 / T024] BEGIN — the map if the owner approved exactly this one; null in every other case
export async function approvedMap(root) {
  const map = readMap(root);
  if (!map) return null;
  // The global install has no ledger reader: no approval can be read there, so there are no areas.
  const reader = new URL('../askgate/ledger.mjs', import.meta.url);
  if (!existsSync(reader)) return null;
  try {
    const { isAnswerEligible, readLedger } = await import(reader.href);
    const entries = readLedger(root);
    const fingerprint = mapFingerprint(map);
    const names = (e) => typeof e.decision === 'string' && e.decision.includes(MAP_FILE) && e.decision.includes(fingerprint);
    return entries.some((e) => e.approved_by === 'owner' && names(e) && isAnswerEligible(e, entries)) ? map : null;
  } catch {
    return null;
  }
}
// [SCOPE 093 / T024] END
