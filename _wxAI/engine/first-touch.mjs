// Context Engine: an area's digest and rules, on the first file a session touches in it (SCOPE-093 FR-024).
//
//   ~/.wxai/engine/<repo-id>/sessions/<session-id>/areas/<reader>/<area>   loaded; holds the size of the added text
//
// <reader> is "main", or the id of a subagent: it has a context of its own, so it gets the area for
// itself. The file is made in one step, so of two calls at once only one loads the area. The main
// session's files go at a compaction, a clear and a new start; the next touch then loads again.
//
// Nothing happens while the area map is missing or the owner has not approved it (area-map.mjs).

import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { buildAreaDigest } from './area-digest.mjs';
import { approvedMap, areaOf, readMap } from './area-map.mjs';
import { ensurePrivateDir, pathId, projectRoot, repoId, sessionDir } from './paths.mjs';
import { setAreas } from './state.mjs';

// [SCOPE 093 / T027] BEGIN — limits, and where a loaded area is noted
// Claude Code shows about 10,000 characters of a hook's text.
const MAX_ADDED = 9_000;
const MAIN = 'main';
const areasDir = (root, sessionId, env) => join(sessionDir(root, sessionId, env), 'areas');
const readerDir = (root, sessionId, agentId, env) => join(areasDir(root, sessionId, env), agentId ? pathId(`/${agentId}`) : MAIN);
// [SCOPE 093 / T027] END

// [SCOPE 093 / T027] BEGIN — the areas a session has loaded, and forgetting them
export function loadedAreas(root, sessionId, env = process.env) {
  const dir = readerDir(root, sessionId, null, env);
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

export function forgetAreas(root, sessionId, env = process.env) {
  rmSync(readerDir(root, sessionId, null, env), { recursive: true, force: true });
}
// [SCOPE 093 / T027] END

// [SCOPE 093 / T031] BEGIN — the main session's loaded areas with their size in characters
export function areaSizes(root, sessionId, env = process.env) {
  const dir = readerDir(root, sessionId, null, env);
  return loadedAreas(root, sessionId, env).map((name) => ({ name, size: Number.parseInt(readFileSync(join(dir, name), 'utf8'), 10) || 0 }));
}
// [SCOPE 093 / T031] END

// [SCOPE 093 / T027] BEGIN — the working tree and the path in it; null when the file is in another repo
function placeOf(root, path) {
  const tree = projectRoot(dirname(path));
  // A session may work in another worktree of its repo: that tree's own map counts.
  if (tree !== root && repoId(tree) !== repoId(root)) return null;
  const rel = relative(tree, path);
  return rel.startsWith('..') || isAbsolute(rel) ? null : { tree, file: rel.replace(/\\/g, '/') };
}
// [SCOPE 093 / T027] END

// [SCOPE 093 / T027] BEGIN — an area's rules: the text while there is room for it, else the path to read
function ruleTexts(tree, rules, room) {
  let left = room;
  return rules.map((rule) => {
    const file = resolve(tree, rule);
    if (!existsSync(file)) return `Rule ${rule}: the file is missing.`;
    const rel = relative(realpathSync(tree), realpathSync(file));
    if (rel.startsWith('..') || isAbsolute(rel)) return `Rule ${rule}: it is outside the project and is not read.`;
    const text = `Rule ${rule}, in force for this area:\n${readFileSync(file, 'utf8').trim()}`;
    if (text.length > left) return `Rule ${rule} is in force for this area: read that file before you change anything here.`;
    left -= text.length;
    return text;
  });
}
// [SCOPE 093 / T027] END

// [SCOPE 093 / T027] BEGIN — the text to add for this call; null when nothing is to be added
// MODIFIED-BY [SCOPE 093 / T031] — the noted area holds its size
export async function firstTouch(root, { sessionId, agentId = null, toolInput, cwd = root }, env = process.env) {
  if (!sessionId || typeof toolInput?.file_path !== 'string') return null;
  const place = placeOf(root, resolve(cwd, toolInput.file_path));
  const draft = place && readMap(place.tree);
  const name = draft && areaOf(draft, place.file)?.name;
  if (!name) return null;
  const dir = readerDir(root, sessionId, agentId, env);
  if (existsSync(join(dir, name))) return null;
  // The approval is checked last: it reads the whole ledger.
  const map = await approvedMap(place.tree);
  const area = map?.areas.find((a) => a.name === name);
  if (!area) return null;
  const digest = readFileSync(buildAreaDigest(place.tree, map, name, env).file, 'utf8').trim();
  const head = `Area "${name}", added once by the Context Engine because a file in it is touched for the first time.`;
  const text = [head, digest, ...ruleTexts(place.tree, area.rules, MAX_ADDED - head.length - digest.length)].join('\n\n');
  ensurePrivateDir(dir, env);
  try {
    writeFileSync(join(dir, name), String(text.length), { flag: 'wx', mode: 0o600 });
  } catch {
    // Another call at the same moment has it, or it cannot be noted: every call would add it again.
    return null;
  }
  // The state file is the main session's own; a subagent's areas are not in that context.
  if (!agentId) {
    try {
      setAreas(root, loadedAreas(root, sessionId, env), env);
    } catch {
      /* the area is loaded all the same */
    }
  }
  return text;
}
// [SCOPE 093 / T027] END
