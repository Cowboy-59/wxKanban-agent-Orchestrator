// Context Engine: where its files live (SCOPE-093 FR-015, FR-016, FR-019, FR-028; plan P1).
//
// Per repo, in the developer's profile and outside every working tree:
//   ~/.wxai/engine/<repo-id>/   engine.log, digests/, sessions/<session-id>/, trees/<tree-id>/
// <repo-id> is a hash of the git common directory, so the main tree and all its worktrees share it.
// WXAI_HOME stands in for the home folder, as in _wxAI/routing/; every test sets it to a temporary folder.

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// [SCOPE 093 / T012] BEGIN — storage constants
export const HOME_VARIABLE = 'WXAI_HOME';
export const STATE_FILE_REL = join('.claude', 'resume', 'engine-state.json');
const PROJECT_SIGNS = ['.wxkanban-project.json', '_wxAI', '.git'];
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — hash a path into a short folder id
// MODIFIED-BY [SCOPE 093 / T022] — exported for the read counters
export function pathId(path) {
  let full = resolve(path);
  try {
    full = realpathSync(full);
  } catch {
    /* a folder that is gone still gets a stable id */
  }
  const key = full.replace(/\\/g, '/');
  return createHash('sha256').update(process.platform === 'win32' ? key.toLowerCase() : key).digest('hex').slice(0, 16);
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — base storage folder, replaceable for tests
export function engineHome(env = process.env) {
  return join(env[HOME_VARIABLE] || homedir(), '.wxai', 'engine');
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T033] BEGIN — the developer's Claude profile, where a global install puts the engine in it, and this copy's own folder
export function profileDir(env = process.env) {
  return env[HOME_VARIABLE] ? join(env[HOME_VARIABLE], '.claude') : env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
}

export function globalEngineDir(profile) {
  return join(profile, 'wxkanban', '_wxAI', 'engine');
}

const OWN_DIR = dirname(fileURLToPath(import.meta.url));
// [SCOPE 093 / T033] END

// [SCOPE 093 / T033] BEGIN — how to call the command line in this repo: its own copy, else the one that is running
export function cliCommand(root) {
  const own = '_wxAI/engine/cli.mjs';
  return existsSync(join(root, own)) ? `node ${own}` : `node "${join(OWN_DIR, 'cli.mjs').replace(/\\/g, '/')}"`;
}
// [SCOPE 093 / T033] END

// [SCOPE 093 / T012] BEGIN — nearest folder upward that is a project or a working tree
export function projectRoot(start) {
  const from = resolve(start);
  for (let dir = from; ; dir = dirname(dir)) {
    if (PROJECT_SIGNS.some((s) => existsSync(join(dir, s)))) return dir;
    if (dirname(dir) === dir) return from;
  }
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — git common directory, read from disk (starts no git process); null outside git
export function gitCommonDir(start) {
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    const dotGit = join(dir, '.git');
    if (existsSync(dotGit)) {
      if (statSync(dotGit).isDirectory()) return dotGit;
      const target = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'))?.[1];
      if (!target) return null;
      const gitDir = resolve(dir, target);
      const common = join(gitDir, 'commondir');
      return existsSync(common) ? resolve(gitDir, readFileSync(common, 'utf8').trim()) : gitDir;
    }
    if (dirname(dir) === dir) return null;
  }
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — one id per repo, shared by its worktrees; a non-git folder uses its own path
export function repoId(root) {
  return pathId(gitCommonDir(root) ?? root);
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — per-repo folder and the engine log in it
export function repoDir(root, env = process.env) {
  return join(engineHome(env), repoId(root));
}

export function logFile(root, env = process.env) {
  return join(repoDir(root, env), 'engine.log');
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — per-session folder; an unusual session id is hashed so it cannot leave the folder
export function sessionDir(root, sessionId, env = process.env) {
  const id = String(sessionId);
  const safe = /^[A-Za-z0-9_-]{1,100}$/.test(id) ? id : createHash('sha256').update(id).digest('hex').slice(0, 32);
  return join(repoDir(root, env), 'sessions', safe);
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — per-working-tree folder in the profile
export function treeDir(root, env = process.env) {
  return join(repoDir(root, env), 'trees', pathId(root));
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — state file: in the working tree with the kit, in the profile without it
export function stateFile(root, env = process.env) {
  const hasKit = existsSync(join(root, '_wxAI')) || existsSync(join(root, '.wxkanban-project.json'));
  return hasKit ? join(root, STATE_FILE_REL) : join(treeDir(root, env), 'engine-state.json');
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — create a folder only its owner can open (0700; Windows: access list for the current user)
// MODIFIED-BY [SCOPE 093 / T020] — a folder that could not be restricted is removed, so a later call cannot use it open
export function ensurePrivateDir(dir, env = process.env) {
  const home = engineHome(env);
  if (!existsSync(home)) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    if (process.platform === 'win32') {
      // Folders and files below inherit this entry.
      const r = spawnSync('icacls', [home, '/inheritance:r', '/grant:r', `${userInfo().username}:(OI)(CI)F`], { windowsHide: true, timeout: 5_000 });
      if (r.status !== 0) {
        rmSync(home, { recursive: true, force: true });
        throw new Error('could not restrict the engine folder to the current user');
      }
    }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T040] BEGIN — Windows: is the engine folder still closed to everyone else? Asked once per session start; set again when it is not
const askIcacls = (args) => spawnSync('icacls', args, { encoding: 'utf8', windowsHide: true, timeout: 2_000 });

/** Closed means one entry, this user's own, set on the folder itself: `PC\user:(OI)(CI)(F)`. */
function isClosed(listed, user) {
  const entries = listed.split(/\r?\n/).filter((l) => /:(\([A-Z,]+\))+\s*$/i.test(l));
  return entries.length === 1 && entries[0].trimEnd().toLowerCase().endsWith(`\\${user}:(oi)(ci)(f)`.toLowerCase());
}

/** Removes nothing: a folder that cannot be closed now is tried again at the next session start. */
export function checkPrivateHome(env = process.env, { platform = process.platform, icacls = askIcacls } = {}) {
  const home = engineHome(env);
  if (platform !== 'win32' || !existsSync(home)) return;
  const user = userInfo().username;
  const now = icacls([home]);
  if (now.status !== 0 || isClosed(now.stdout, user)) return;
  // /grant:r leaves the entries of other accounts; /reset takes them out.
  icacls([home, '/reset']);
  icacls([home, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`]);
}
// [SCOPE 093 / T040] END

// [SCOPE 093 / T012] BEGIN — owner-only file writes: whole file (through a rename) and one appended line
// MODIFIED-BY [SCOPE 093 / T040] — a write that fails leaves no temporary file: it can hold part of an original
export function writePrivate(file, text, env = process.env) {
  ensurePrivateDir(dirname(file), env);
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export function appendPrivate(file, line, env = process.env) {
  ensurePrivateDir(dirname(file), env);
  appendFileSync(file, `${line}\n`, { mode: 0o600 });
}
// [SCOPE 093 / T012] END
