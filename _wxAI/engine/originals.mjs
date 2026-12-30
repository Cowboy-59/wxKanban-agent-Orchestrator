// Context Engine: exact originals of trimmed results (SCOPE-093 FR-019; plan P1).
//
//   ~/.wxai/engine/<repo-id>/sessions/<session-id>/originals/<tool-use-id>.txt
//
// Owner-only (folders 0700, files 0600; Windows: the access list set on the engine folder). Kept as
// they are, not scrubbed: they never leave this machine. A restore is an ordinary Read or Grep of the
// file by the model; no function here gives original content back.
//
// Ending a session removes nothing, so a resumed session can still restore. They go when Claude Code
// has removed the session's transcript (checked at every session start), or by `cli.mjs wipe`.
//
// The session's small files (LEFTOVERS: names, sizes and switches, never content) go on the same check,
// but only once the weekly figure has counted the session and nothing was written to them since. The
// session's folder stays: the weekly figure reads its name. A wipe leaves the small files.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { engineHome, gitCommonDir, repoDir, sessionDir, writePrivate } from './paths.mjs';

// [SCOPE 093 / T020] BEGIN — names in a session's folder and in a repo's folder
const ORIGINALS = 'originals';
const TRANSCRIPT_FILE = 'transcript.json';
const REPO_FILE = 'repo.json';
// A session Claude Code keeps no transcript of cannot be resumed; its originals outlive it by this much.
const NO_TRANSCRIPT_MS = 24 * 3_600_000;
// [SCOPE 093 / T020] END

// [SCOPE 093 / T041] BEGIN — a session's small files that go with its originals, and the weekly figure's stamp
const LEFTOVERS = ['trims.jsonl', 'guard.json', 'switches.json', 'status.json', 'reads', 'claims'];
const COUNTED_FILE = 'counted.json';
// [SCOPE 093 / T041] END

// [SCOPE 093 / T020] BEGIN — small readers: a JSON object, and the folders in a folder; missing reads as empty
function readObject(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) ?? {};
  } catch {
    return {};
  }
}

function folders(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(dir, e.name));
}
// [SCOPE 093 / T020] END

// [SCOPE 093 / T020] BEGIN — file for one original; an unusual tool-use id is hashed so it cannot leave the folder
export function originalFile(root, sessionId, toolUseId, env = process.env) {
  const id = String(toolUseId);
  const safe = /^[A-Za-z0-9_-]{1,100}$/.test(id) ? id : createHash('sha256').update(id).digest('hex').slice(0, 32);
  return join(sessionDir(root, sessionId, env), ORIGINALS, `${safe}.txt`);
}
// [SCOPE 093 / T020] END

// [SCOPE 093 / T020] BEGIN — note which repo a folder belongs to, and where a session's transcript is
export function noteRepo(root, env = process.env) {
  const file = join(repoDir(root, env), REPO_FILE);
  const repo = resolve(gitCommonDir(root) ?? root);
  if (readObject(file).repo !== repo) writePrivate(file, `${JSON.stringify({ repo })}\n`, env);
}

export function noteTranscript(root, sessionId, transcript, env = process.env) {
  const path = typeof transcript === 'string' && transcript ? transcript : null;
  const file = join(sessionDir(root, sessionId, env), TRANSCRIPT_FILE);
  const now = { path, seen: path !== null && existsSync(path) };
  const before = readObject(file);
  if (before.path !== now.path || before.seen !== now.seen) writePrivate(file, `${JSON.stringify(now)}\n`, env);
}
// [SCOPE 093 / T020] END

// [SCOPE 093 / T020] BEGIN — save one exact original and give its path; throws when it cannot be saved exactly
export function saveOriginal(root, { sessionId, toolUseId, text, transcript }, env = process.env) {
  if (!sessionId || !toolUseId) throw new Error('an original needs a session id and a tool-use id');
  // A broken surrogate pair cannot be written as UTF-8 without changing it.
  if (!text.isWellFormed()) throw new Error('the original is not valid text');
  const file = originalFile(root, sessionId, toolUseId, env);
  noteRepo(root, env);
  noteTranscript(root, sessionId, transcript, env);
  writePrivate(file, text, env);
  return file;
}
// [SCOPE 093 / T020] END

// [SCOPE 093 / T020] BEGIN — is a path in the saved originals (or a folder that holds them)? Links are followed
const real = (path) => (existsSync(path) ? realpathSync(path) : resolve(path));

export function isSavedOriginal(path, { cwd = process.cwd(), env = process.env } = {}) {
  const rel = relative(real(engineHome(env)), real(resolve(cwd, path)));
  const parts = rel.split(/[\\/]/);
  if (isAbsolute(rel) || parts[0] === '..') return false;
  return parts.length === 1 || parts[1] === 'sessions';
}
// [SCOPE 093 / T020] END

// [SCOPE 093 / T020] BEGIN — remove one session's originals; gives how many files went
function removeFrom(session) {
  const dir = join(session, ORIGINALS);
  if (!existsSync(dir)) return 0;
  const files = readdirSync(dir).length;
  rmSync(dir, { recursive: true, force: true });
  rmSync(join(session, TRANSCRIPT_FILE), { force: true });
  return files;
}
// [SCOPE 093 / T020] END

// [SCOPE 093 / T041] BEGIN — the weekly figure's stamp in a session's folder: when the session was counted
export function noteCounted(session, at, env = process.env) {
  writePrivate(join(session, COUNTED_FILE), `${JSON.stringify({ at })}\n`, env);
}
// [SCOPE 093 / T041] END

// [SCOPE 093 / T041] BEGIN — remove the small files of a session with no originals left, when counted and unchanged since
function newestWrite(path) {
  if (!existsSync(path)) return 0;
  const { mtimeMs } = statSync(path);
  if (!statSync(path).isDirectory()) return mtimeMs;
  return readdirSync(path).reduce((newest, name) => Math.max(newest, newestWrite(join(path, name))), mtimeMs);
}

function removeLeftovers(session, now) {
  const { at } = readObject(join(session, COUNTED_FILE));
  const paths = LEFTOVERS.map((name) => join(session, name));
  const newest = Math.max(...paths.map(newestWrite));
  if (!Number.isFinite(at) || newest === 0 || newest >= at) return;
  // A session that was never trimmed, or was wiped, can still be in use or be resumed. Its transcript is
  // then named by its status only. When nothing names one, nothing shows that the session is over.
  const { path, seen } = readObject(join(session, TRANSCRIPT_FILE));
  const transcript = path ?? readObject(join(session, 'status.json')).transcript;
  if (typeof transcript !== 'string' || existsSync(transcript)) return;
  if (seen !== true && now - newest < NO_TRANSCRIPT_MS) return;
  for (const p of paths) rmSync(p, { recursive: true, force: true });
}
// [SCOPE 093 / T041] END

// [SCOPE 093 / T020] BEGIN — retention: remove originals whose session's transcript is gone, in every repo of this developer
// MODIFIED-BY [SCOPE 093 / T041] — the session's small files too, once the weekly figure has counted it
export function removeExpired({ keep = null, env = process.env, now = Date.now() } = {}) {
  let files = 0;
  for (const repo of folders(engineHome(env))) {
    for (const session of folders(join(repo, 'sessions'))) {
      if (session === keep) continue;
      const dir = join(session, ORIGINALS);
      if (existsSync(dir)) {
        const { path, seen } = readObject(join(session, TRANSCRIPT_FILE));
        if (typeof path === 'string' && existsSync(path)) continue;
        if (seen !== true && now - statSync(dir).mtimeMs < NO_TRANSCRIPT_MS) continue;
      }
      try {
        removeLeftovers(session, now);
      } catch {
        /* a small file that cannot be removed must not keep the originals */
      }
      files += removeFrom(session);
    }
  }
  return files;
}
// [SCOPE 093 / T020] END

// [SCOPE 093 / T020] BEGIN — the wipe command: this repo's originals, from every session and worktree
export function wipeOriginals(root, env = process.env) {
  return folders(join(repoDir(root, env), 'sessions')).reduce((files, session) => files + removeFrom(session), 0);
}
// [SCOPE 093 / T020] END

// [SCOPE 093 / T020] BEGIN — profile folders whose repo no longer exists; listed for the developer, never removed here
export function foldersWithoutRepo(env = process.env) {
  return folders(engineHome(env)).filter((dir) => {
    const { repo } = readObject(join(dir, REPO_FILE));
    return typeof repo === 'string' && !existsSync(repo);
  });
}
// [SCOPE 093 / T020] END
