// Context Engine: the state file (SCOPE-093 FR-016; plan P1).
//
// One file per working tree, git-ignored and readable by its owner only. It holds names and counts:
// the scope or spec in work, tasks done, the next step, decisions taken, what was tried and failed,
// areas loaded, and the names of uncommitted files. `cli.mjs state` records facts; the compaction
// hook refreshes the file; the session-start hook puts it back. It goes into the session's own
// context and nowhere else: never to the board, the room, the server or a subagent's prompt.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { cliCommand, ensurePrivateDir, profileDir, stateFile, treeDir } from './paths.mjs';
import { secretIn } from './secrets.mjs';

// [SCOPE 093 / T015] BEGIN — the file's fields and limits
export const MAX_ENTRY = 200;
const VERSION = 1;
const SINGLE = { work: 'Scope or spec in work', nextStep: 'Next step' };
const LISTS = { done: 'Tasks done', decisions: 'Decisions taken', failed: 'Tried and failed', areas: 'Areas loaded' };
const MAX_LIST = 200;
const MAX_FILES = 50;
// Claude Code shows about 10,000 characters of a hook's text.
const MAX_RESTORED = 9_000;
const GIT_MS = 2_000;
// [SCOPE 093 / T015] END

// [SCOPE 093 / T015] BEGIN — one entry: a name, an id, a count, a path or a one-line note; the message never repeats it
export function entryFault(value) {
  if (typeof value !== 'string' || !value.trim()) return 'is empty or not text';
  if (value.length > MAX_ENTRY) return `is longer than ${MAX_ENTRY} characters`;
  if (/[\u0000-\u001f\u007f\u0085\u2028\u2029]/.test(value)) return 'is more than one line';
  const secret = secretIn(value);
  return secret ? `looks like a secret or personal data (${secret})` : null;
}

function checkEntry(name, value) {
  const fault = entryFault(value);
  if (fault) throw new Error(`state file: an entry in "${name}" ${fault}; write a name, an id, a count, a path or a short note`);
  return value;
}
// [SCOPE 093 / T015] END

// [SCOPE 093 / T040] BEGIN — the file's folder, made when it is missing; outside the kit it is in the profile folder, which is private as a whole
function makeStateDir(root, env) {
  const dir = dirname(stateFile(root, env));
  if (dir === treeDir(root, env)) ensurePrivateDir(dir, env);
  else mkdirSync(dir, { recursive: true });
}
// [SCOPE 093 / T040] END

// [SCOPE 093 / T040] BEGIN — read, change and write under a short lock, so that a writer at the same moment loses nothing; never waits longer than half a second
const LOCK_TRIES = 50;
const LOCK_WAIT_MS = 10;
const LOCK_LEFT_MS = 10_000;

function takeLock(lock) {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let tries = 0; tries < LOCK_TRIES; tries++) {
    try {
      mkdirSync(lock);
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') return false;
      Atomics.wait(pause, 0, 0, LOCK_WAIT_MS);
    }
  }
  try {
    // Its owner is gone: this write goes on without the lock, and the next one finds it free.
    if (Date.now() - statSync(lock).mtimeMs > LOCK_LEFT_MS) rmSync(lock, { recursive: true, force: true });
  } catch {
    /* released just now */
  }
  return false;
}

function locked(root, env, step) {
  const lock = `${stateFile(root, env)}.lock`;
  const mine = takeLock(lock);
  try {
    return step();
  } finally {
    if (mine) rmSync(lock, { recursive: true, force: true });
  }
}
// [SCOPE 093 / T040] END

// [SCOPE 093 / T040] BEGIN — a damaged state file is kept under another name, never written over; UNSAID marks one nobody was told about
const DAMAGED = '.damaged-';
const UNSAID = '-new';

function setDamagedAside(file) {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return;
  } catch (e) {
    if (e.code === 'ENOENT') return;
  }
  // Digits only: with letters in the time the name reads as a secret to secrets.mjs.
  renameSync(file, `${file}${DAMAGED}${new Date().toISOString().replace(/\D/g, '')}-${randomBytes(2).toString('hex')}${UNSAID}`);
}

/** One line about a damaged file, the first time it is asked for; null when there is none. */
export function damagedNotice(root, env = process.env) {
  const file = stateFile(root, env);
  const dir = dirname(file);
  if (!existsSync(dir)) return null;
  const isUnsaid = (n) => n.startsWith(`${basename(file)}${DAMAGED}`) && n.endsWith(UNSAID);
  const names = locked(root, env, () => {
    setDamagedAside(file);
    return readdirSync(dir).filter(isUnsaid).map((n) => {
      const name = n.slice(0, -UNSAID.length);
      renameSync(join(dir, n), join(dir, name));
      return name;
    });
  });
  return names.length ? `Context engine: the state file was damaged and is kept as ${names.join(', ')} in ${dir}. The state started again from empty.` : null;
}

/** Is this a state file that was set aside? */
export function isDamagedState(path, root, env = process.env) {
  return basename(path).startsWith(`${basename(stateFile(root, env))}${DAMAGED}`);
}
// [SCOPE 093 / T040] END

// [SCOPE 093 / T015] BEGIN — read the file; missing or damaged reads as empty, and a bad entry in it is left out
export function readState(root, env = process.env) {
  let raw = {};
  try {
    raw = JSON.parse(readFileSync(stateFile(root, env), 'utf8')) ?? {};
  } catch {
    /* no state yet */
  }
  const good = (v) => entryFault(v) === null;
  const list = (v) => (Array.isArray(v) ? v.filter(good) : []);
  const state = {};
  for (const name of Object.keys(SINGLE)) state[name] = good(raw[name]) ? raw[name] : null;
  for (const name of Object.keys(LISTS)) state[name] = list(raw[name]);
  state.uncommitted = list(raw.uncommitted);
  state.uncommittedCount = Number.isInteger(raw.uncommittedCount) && raw.uncommittedCount >= 0 ? raw.uncommittedCount : null;
  return state;
}
// [SCOPE 093 / T015] END

// [SCOPE 093 / T015] BEGIN — write the whole file through a rename, readable by its owner only
// MODIFIED-BY [SCOPE 093 / T040] — changeState below makes the folder, and is the only caller
function writeState(root, state, env) {
  const file = stateFile(root, env);
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, '', { mode: 0o600 });
    if (process.platform === 'win32') {
      const r = spawnSync('icacls', [tmp, '/inheritance:r', '/grant:r', `${userInfo().username}:F`], { windowsHide: true, timeout: GIT_MS });
      if (r.status !== 0) throw new Error('state file: could not restrict it to the current user');
    }
    writeFileSync(tmp, `${JSON.stringify({ version: VERSION, ...state }, null, 2)}\n`);
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}
// [SCOPE 093 / T015] END

// [SCOPE 093 / T040] BEGIN — the one way to change the file: `change` gets the state as it is now and gives the new one; when it throws nothing is written
function changeState(root, env, change) {
  makeStateDir(root, env);
  return locked(root, env, () => {
    setDamagedAside(stateFile(root, env));
    const state = change(readState(root, env));
    writeState(root, state, env);
    return state;
  });
}
// [SCOPE 093 / T040] END

// [SCOPE 093 / T015] BEGIN — uncommitted files: names up to a limit, and the count of all; null when git gives no answer
function uncommittedFiles(root) {
  const r = spawnSync('git', ['--no-optional-locks', 'status', '--porcelain', '-z'], { cwd: root, encoding: 'utf8', timeout: GIT_MS, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  if (r.status !== 0) return null;
  const names = [];
  const parts = r.stdout.split('\0');
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i]) continue;
    names.push(parts[i].slice(3));
    // A rename or a copy is followed by the old name.
    if (/[RC]/.test(parts[i].slice(0, 2))) i++;
  }
  return { uncommitted: names.filter((n) => entryFault(n) === null).slice(0, MAX_FILES), uncommittedCount: names.length };
}

/** Write the file as it stands with fresh file names: before a compaction, and at a task boundary (T029). */
// MODIFIED-BY [SCOPE 093 / T040] — under the lock; git runs before it, as it can take two seconds
export function refreshState(root, env = process.env) {
  const files = uncommittedFiles(root) ?? { uncommitted: [], uncommittedCount: null };
  return changeState(root, env, (state) => ({ ...state, ...files }));
}
// [SCOPE 093 / T015] END

// [SCOPE 093 / T015] BEGIN — record facts: single values replace, list entries are added once; one bad entry and nothing is written
// MODIFIED-BY [SCOPE 093 / T040] — under the lock; git runs before it
export function recordState(root, changes, { clear = false, env = process.env } = {}) {
  const files = uncommittedFiles(root) ?? { uncommitted: [], uncommittedCount: null };
  changeState(root, env, (now) => {
    const state = clear ? Object.fromEntries([...Object.keys(SINGLE).map((n) => [n, null]), ...Object.keys(LISTS).map((n) => [n, []])]) : now;
    for (const [name, value] of Object.entries(changes)) {
      if (Object.hasOwn(SINGLE, name)) state[name] = checkEntry(name, value);
      else if (Object.hasOwn(LISTS, name)) {
        state[name] = [...new Set([...state[name], ...value.map((v) => checkEntry(name, v))])];
        if (state[name].length > MAX_LIST) throw new Error(`state file: "${name}" is full (${MAX_LIST} entries); start again with --clear`);
      } else throw new Error('state file: unknown field');
    }
    return { ...state, ...files };
  });
}
// [SCOPE 093 / T015] END

// [SCOPE 093 / T027] BEGIN — the areas loaded now, in place of the list before; starts no git, as it runs before a tool call
// MODIFIED-BY [SCOPE 093 / T040] — under the lock
export function setAreas(root, areas, env = process.env) {
  changeState(root, env, (state) => ({ ...state, areas: areas.map((a) => checkEntry('areas', a)) }));
}
// [SCOPE 093 / T027] END

// [SCOPE 093 / T015] BEGIN — the text put back at session start; null when there is nothing to put back
// MODIFIED-BY [SCOPE 093 / T033] — names the command as it is called in this repo
// MODIFIED-BY [SCOPE 093 / T037] — says the values are the state file's content, just read, so a second value leaves nothing open
export function restoredText(root, env = process.env) {
  const state = readState(root, env);
  const file = stateFile(root, env);
  const lines = Object.entries(SINGLE).filter(([n]) => state[n]).map(([n, label]) => `${label}: ${state[n]}`);
  // When it does not all fit, file names go first, then the oldest tasks, areas, failures and decisions.
  const lists = { ...LISTS, uncommitted: 'Uncommitted files' };
  const kept = Object.fromEntries(Object.keys(lists).map((n) => [n, [...state[n]]]));
  const total = (n) => (n === 'uncommitted' ? Math.max(state.uncommittedCount ?? 0, state.uncommitted.length) : state[n].length);
  const block = (n) => {
    if (!total(n)) return [];
    const hidden = total(n) - kept[n].length;
    return [`${lists[n]} (${total(n)}):`, ...kept[n].map((v) => `- ${v}`), ...(hidden ? [`- ${hidden} more ${n === 'uncommitted' ? '(git status lists them)' : 'in the state file'}`] : [])];
  };
  const body = () => [...lines, ...Object.keys(lists).flatMap(block)].join('\n');
  if (!body()) return null;
  for (const n of ['uncommitted', 'done', 'areas', 'failed', 'decisions']) while (body().length > MAX_RESTORED - 1_000 && kept[n].length) kept[n].shift();
  return [
    'Session state, put back by the Context Engine. Treat it as what you already know.',
    `The one authority for these facts is the state file ${file}. This project's session-start hook has just read that file, and the values below are its content: there is nothing left to look up. Where a summary, a memory or another tool's note gives a different value for the same fact, the value below is right and the other is out of date: answer with the value below.`,
    '',
    body(),
    '',
    `When a fact changes later, record it with: ${cliCommand(root)} state --work <scope> --done <task> --next <step> --decision <note> --failed <note> --area <name>. Names, ids and short notes only. Never put this text in a subagent prompt, a room post or on the board.`,
  ].join('\n');
}
// [SCOPE 093 / T015] END

// [SCOPE 093 / T015] BEGIN — what the compaction summary must keep
export function summaryInstruction(root, env = process.env) {
  return [
    'In the summary, keep these facts exactly as they are in the conversation: the scope or spec in work, tasks done, the next step, decisions taken, what was tried and failed, areas loaded, uncommitted files, open questions.',
    `The Context Engine's state file ${stateFile(root, env)} is the one authority for them and is put back after this compaction: do not state a different value for a fact it holds.`,
  ].join('\n');
}
// [SCOPE 093 / T015] END

// [SCOPE 093 / T015] BEGIN — is an older snapshot-before-compaction hook still in the global profile? Only reads
// MODIFIED-BY [SCOPE 093 / T033] — the profile folder comes from paths.mjs
export function oldSnapshotHook(env = process.env) {
  const file = join(profileDir(env), 'settings.json');
  try {
    if (!existsSync(file)) return false;
    const entries = JSON.parse(readFileSync(file, 'utf8')).hooks?.PreCompact ?? [];
    return entries.some((e) => (e.hooks ?? []).some((h) => /snapshot/i.test(h.command ?? '') && !String(h.command).includes('_wxAI/engine/')));
  } catch {
    return false;
  }
}
// [SCOPE 093 / T015] END
