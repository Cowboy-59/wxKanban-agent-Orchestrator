// Context Engine: are the engine's files the ones the kit shipped? (SCOPE-093 FR-026 a)
//
// hashes.json lists every .mjs file of the engine, because each hook file imports the others. A file
// that changed, is missing or was added is a mismatch. There is no exemption switch. In the kit's own
// source repo `cli.mjs rebuild-hashes` rebuilds the list; until then a mismatch gives the notice there too.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// [SCOPE 093 / T013] BEGIN — where the engine and its hash list are, and what marks the kit's source repo
export const ENGINE_DIR = dirname(fileURLToPath(import.meta.url));
export const HASH_FILE = 'hashes.json';
// The release script stays in the source repo: no kit carries it.
const SOURCE_REPO_SIGN = join('scripts', 'sync-to-orchestrator.mjs');
// [SCOPE 093 / T013] END

// [SCOPE 093 / T040] BEGIN — stands in for the hash of a file that cannot be read (a dangling link, a folder, no permission)
const UNREADABLE = 'unreadable';

function hashFile(file) {
  try {
    return createHash('sha256').update(readFileSync(file, 'latin1').replace(/\r\n/g, '\n'), 'latin1').digest('hex');
  } catch {
    return UNREADABLE;
  }
}
// [SCOPE 093 / T040] END

// [SCOPE 093 / T013] BEGIN — hash every engine file; line endings do not count (a Windows checkout changes them)
// MODIFIED-BY [SCOPE 093 / T040] — a file that cannot be read never throws; its value matches no hash
export function hashEngine(dir = ENGINE_DIR) {
  const names = readdirSync(dir, { recursive: true, encoding: 'utf8' }).map((n) => n.replace(/\\/g, '/')).filter((n) => n.endsWith('.mjs')).sort();
  return Object.fromEntries(names.map((n) => [n, hashFile(join(dir, n))]));
}
// [SCOPE 093 / T013] END

// [SCOPE 093 / T013] BEGIN — names of the files that differ from the list; an unreadable list counts as one difference
export function changedFiles(dir = ENGINE_DIR) {
  let listed;
  try {
    listed = JSON.parse(readFileSync(join(dir, HASH_FILE), 'utf8')).files;
    if (!listed || typeof listed !== 'object') return [HASH_FILE];
  } catch {
    return [HASH_FILE];
  }
  const actual = hashEngine(dir);
  return [...new Set([...Object.keys(listed), ...Object.keys(actual)])].filter((n) => listed[n] !== actual[n]).sort();
}
// [SCOPE 093 / T013] END

// [SCOPE 093 / T013] BEGIN — rebuild the list, in the kit's source repo only
// MODIFIED-BY [SCOPE 093 / T040] — refuses while a file cannot be read
export function rebuildHashes(root) {
  if (!existsSync(join(root, SOURCE_REPO_SIGN))) {
    throw new Error("the hash list is rebuilt only in the kit's source repo; here, reinstall the kit to restore the engine files");
  }
  const dir = join(root, '_wxAI', 'engine');
  const files = hashEngine(dir);
  const unreadable = Object.keys(files).filter((n) => files[n] === UNREADABLE);
  if (unreadable.length) throw new Error(`engine files that cannot be read: ${unreadable.join(', ')}; the hash list was not changed`);
  const file = join(dir, HASH_FILE);
  writeFileSync(`${file}.tmp`, `${JSON.stringify({ version: 1, files }, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
  return Object.keys(files).length;
}
// [SCOPE 093 / T013] END
