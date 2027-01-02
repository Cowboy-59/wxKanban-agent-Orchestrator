// SPEC-165 — the Developer Session's half of the Room Session Line: shared by the claim hook, the
// inbox Stop hook, the idle watcher and the push guard. Plain Node ESM, no dependencies, no
// network, no database, never touches .env. Every function is synchronous and never throws to its
// caller unless it says so: a hook failure must never break a session.
//
// The file shapes match wxkanban-agent/apps/remote-bridge/src/session-inbox.ts (zod there, a
// hand-written check here, because hooks carry no dependencies).

import { createRequire } from 'node:module';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync, openSync, readSync, closeSync, fstatSync, statSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';

// [SCOPE 165 / T010] BEGIN — paths, the Inbox Claim and the session state file (FR-003, FR-005)
// [SCOPE 165 / T010] MODIFIED-BY — DQ-14: state lock for take and state changes
// [SCOPE 165 / T023] MODIFIED-BY — C-1/C-2: the lock tells its caller whether it is held; a stale lock is broken only when the file moved is the file judged
// [SCOPE 165 / T021] MODIFIED-BY — DQ-21: writeState can keep a record's own time stamp; a lock dated in the future is stale
// [SCOPE 165 / T032] MODIFIED-BY — DQ-33: a caller may wait longer for the lock (hooks 2.5 s); one breaker at a time (.state-lock.break)
export function sessionPaths(root) {
  const wxai = join(root, '.wxai');
  const inbox = join(wxai, 'session-inbox');
  return {
    wxai,
    inbox,
    claim: join(inbox, 'claim'),
    watcher: join(inbox, 'watcher.json'),
    outbox: join(wxai, 'session-outbox'),
    state: join(wxai, 'session-state.json'),
    lock: join(wxai, 'remote-session.lock'),
    // DQ-14: held for a few ms around a state change that must not interleave (the agent skips dot files)
    stateLock: join(inbox, '.state-lock'),
  };
}

/** The project root for a hook: the harness's project dir, else the hook input's cwd. */
export function hookRoot(input) {
  return process.env.CLAUDE_PROJECT_DIR || input?.cwd || process.cwd();
}

/** Temp file, then rename: a reader never sees half a file. Throws on failure. */
export function writeAtomic(path, text, dir) {
  mkdirSync(dir, { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
  try {
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* best effort */ }
    throw err;
  }
}

export function readClaim(root) {
  try {
    const id = readFileSync(sessionPaths(root).claim, 'utf8').trim();
    return id || null;
  } catch {
    return null;
  }
}

/** FR-005: the last session a person typed in holds the claim. */
export function writeClaim(root, sessionId) {
  const p = sessionPaths(root);
  writeAtomic(p.claim, `${sessionId}\n`, p.inbox);
}

const STATES = new Set(['idle', 'working']);

/** The state file, or null when missing or malformed. */
export function readState(root) {
  try {
    const s = JSON.parse(readFileSync(sessionPaths(root).state, 'utf8'));
    if (!s || typeof s !== 'object' || !STATES.has(s.state) || typeof s.origin !== 'string' || !s.origin) return null;
    return s;
  } catch {
    return null;
  }
}

/**
 * Writes the state: idle | working, the turn's origin ("local" or an instruction id) and the
 * session it belongs to. An instruction turn also keeps who sent it, for the reply tag.
 */
export function writeState(root, state, opts) {
  const p = sessionPaths(root);
  // keepAt: a record moved or amended, not a new event, keeps the time it was made (DQ-21)
  const at = opts?.keepAt === true && typeof state.at === 'string' ? state.at : new Date().toISOString();
  const body = { ...state, at };
  writeAtomic(p.state, `${JSON.stringify(body)}\n`, p.wxai);
}

const STATE_LOCK_WAIT_MS = 150;
const STATE_LOCK_STALE_MS = 2000;
/**
 * DQ-33: how long the claim hook and the Stop hook wait for the state lock. Longer than the stale
 * age, so a lock whose holder stalled is broken and taken within the wait; well inside the hooks'
 * timeouts (5 s and 10 s). The watcher keeps the short wait: it tries again at its next poll.
 */
export const HOOK_LOCK_WAIT_MS = 2500;

/** A lock (or breaker lock) last written more than 2 s ago, or dated in the future, is stale. */
function staleTime(mtimeMs) {
  return Math.abs(Date.now() - Number(mtimeMs)) > STATE_LOCK_STALE_MS;
}

function pauseMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// A busy holder's lock (EEXIST), or on Windows one being deleted or held open by a scanner.
const STATE_LOCK_RETRY = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY']);

function lockToken(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * A lock older than 2 s belongs to a crashed or stalled holder. Its age and its owner token are read
 * through one open handle, so both are the same file's, and the handle stays open to the end, so
 * that file's identity cannot be given to a newer lock meanwhile. The lock is then moved aside and
 * checked to be the file judged stale (same file identity, same token): if a live lock replaced it
 * in between, that one is put back. Any failure leaves the lock alone; the caller's deadline still
 * ends the wait.
 *
 * DQ-33: only one caller judges and breaks at a time. It first creates the breaker lock
 * (`.state-lock.break`, exclusive create); a caller that cannot get it breaks nothing and keeps
 * waiting for the state lock. A breaker lock older than 2 s (a breaker that crashed) is cleared by
 * a plain age check. While the breaker lock exists, a caller that creates the state lock lets it go
 * again (see withStateLock), so a live lock moved aside by mistake is always put back.
 */
function breakStaleLock(lock) {
  try {
    if (!staleTime(statSync(lock).mtimeMs)) return; // cheap first look: a busy holder's lock
  } catch {
    return; // gone: the caller tries to create it
  }
  const breaker = `${lock}.break`;
  const mark = `${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(breaker, mark, { flag: 'wx', mode: 0o600 });
  } catch {
    try {
      if (staleTime(statSync(breaker).mtimeMs)) unlinkSync(breaker);
    } catch { /* gone, or another caller cleared it */ }
    return; // another caller is breaking: keep waiting for the lock
  }
  let fd;
  try {
    fd = openSync(lock, 'r');
    const judged = fstatSync(fd, { bigint: true });
    if (!staleTime(judged.mtimeMs)) return; // a time in the future is stale too
    const seen = readFileSync(fd, 'utf8');
    const aside = `${lock}.${randomUUID().slice(0, 8)}.broken`;
    renameSync(lock, aside);
    let same = false;
    try {
      const moved = statSync(aside, { bigint: true });
      // A file system that reports no file identity (0) is judged by the token alone.
      const sameFile = judged.ino === 0n || moved.ino === 0n || (moved.ino === judged.ino && moved.dev === judged.dev);
      same = sameFile && lockToken(aside) === seen;
    } catch { /* cannot tell: put it back */ }
    if (!same) putBack(aside, lock);
    try { unlinkSync(aside); } catch { /* a dot file the agent ignores */ }
  } catch { /* gone, or not ours to break */ } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
    if (lockToken(breaker) === mark) try { unlinkSync(breaker); } catch { /* cleared by age */ }
  }
}

/**
 * A live lock moved aside goes back. A caller that created the state lock in the gap sees the
 * breaker lock and lets its own go, so the link is retried for a short, bounded time.
 */
function putBack(aside, lock) {
  const until = Date.now() + 100;
  for (;;) {
    try {
      linkSync(aside, lock);
      return;
    } catch (err) {
      if (err?.code !== 'EEXIST' || Date.now() >= until) return;
    }
    pauseMs(1);
  }
}

/** True while another caller is breaking a stale lock; a breaker lock older than 2 s is cleared. */
function breaking(lock) {
  const breaker = `${lock}.break`;
  try {
    if (!staleTime(statSync(breaker).mtimeMs)) return true;
    unlinkSync(breaker);
  } catch { /* none */ }
  return false;
}

/**
 * DQ-14: runs fn while holding the state lock, so the watcher's check-take-mark, the claim hook's
 * claim-and-state change and the Stop hook's take-or-idle never interleave. Waits at most 150 ms by
 * default (`opts.waitMs` sets another wait: the hooks use HOOK_LOCK_WAIT_MS); a lock older than
 * 2 s is broken. If the lock cannot be had, fn runs anyway: a hook must never hang a session. fn is
 * told which: it is called with `{ held }`, true only while this call holds the lock. A caller that
 * does not hold it must not write over another process's record (DQ-33); the watcher, which can
 * wait for its next poll, takes nothing. The lock holds an owner token and is released only by its
 * owner. Returns fn's result; fn's exceptions pass through.
 */
export function withStateLock(root, fn, opts) {
  const p = sessionPaths(root);
  const token = `${process.pid}-${randomUUID()}`;
  const waitMs = Number.isFinite(opts?.waitMs) && opts.waitMs >= 0 ? opts.waitMs : STATE_LOCK_WAIT_MS;
  let held = false;
  try {
    mkdirSync(p.inbox, { recursive: true });
    const until = Date.now() + waitMs;
    for (;;) {
      try {
        const fd = openSync(p.stateLock, 'wx');
        try {
          writeSync(fd, token);
          held = true;
        } finally {
          closeSync(fd);
          if (!held) try { unlinkSync(p.stateLock); } catch { /* best effort */ }
        }
        // DQ-33: a breaker may have moved a live lock aside and be about to put it back: let go
        if (breaking(p.stateLock)) {
          held = false;
          if (lockToken(p.stateLock) === token) try { unlinkSync(p.stateLock); } catch { /* best effort */ }
        } else {
          break;
        }
      } catch (err) {
        if (held || !STATE_LOCK_RETRY.has(err?.code)) break;
      }
      if (Date.now() >= until) break;
      breakStaleLock(p.stateLock);
      pauseMs(5);
    }
  } catch { /* no lock: run unguarded */ }
  try {
    return fn({ held });
  } finally {
    if (held && lockToken(p.stateLock) === token) try { unlinkSync(p.stateLock); } catch { /* best effort */ }
  }
}
// [SCOPE 165 / T010] END

// [SCOPE 165 / T042] BEGIN — take lock: owner token, a dead taker's lock broken after 2 s, leftovers removed (FR-006, DQ-55)
/**
 * DQ-55 (TPF-23): creates an instruction's take lock holding `token`. A lock already there is
 * judged by the state lock's rule: more than 2 s old (or dated in the future) means its taker died
 * or stalled, so it is broken (breakStaleLock: one breaker, judged through one handle, put back when
 * a live lock replaced it) and the create is tried once more. A lock created while another caller
 * is breaking is let go. True only while this call holds the lock. Breaking a stalled taker's lock
 * can never run an instruction twice: only the taker whose delete of the instruction file succeeds
 * runs it (takeOldest).
 */
function takeLock(lock, token) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd;
    try {
      fd = openSync(lock, 'wx', 0o600);
    } catch (err) {
      if (attempt === 0 && err?.code === 'EEXIST') {
        breakStaleLock(lock);
        continue;
      }
      return false; // a live taker holds it, or the folder is not writable
    }
    let written = false;
    try {
      writeSync(fd, token);
      written = true;
    } catch { /* no token: not held */ } finally {
      try { closeSync(fd); } catch { /* closed */ }
    }
    if (!written) {
      try { unlinkSync(lock); } catch { /* best effort */ }
      return false;
    }
    if (breaking(lock)) {
      releaseTakeLock(lock, token); // a breaker may be putting a live lock back here
      return false;
    }
    return true;
  }
  return false;
}

/** Removes the take lock only while it still holds this taker's token. */
function releaseTakeLock(lock, token) {
  if (lockToken(lock) === token) try { unlinkSync(lock); } catch { /* best effort */ }
}

/**
 * DQ-55: removes take-lock leftovers no taker will remove: a stale `.lock-<name>` whose instruction
 * is gone (taken, or set aside by the agent's sweep) and a stale `.lock-<name>.break` or
 * `.lock-<name>.<id>.broken` left by a breaker that died. A fresh one is left alone: its owner is
 * still at work. A dead breaker's files go first, so they cannot hold up the break. Never throws.
 */
function clearTakeLeftovers(dir, entries, waiting) {
  const locks = entries.filter((n) => n.startsWith('.lock-'));
  for (const entry of locks) {
    if (!entry.endsWith('.break') && !entry.endsWith('.broken')) continue;
    try {
      const path = join(dir, entry);
      if (staleTime(statSync(path).mtimeMs)) unlinkSync(path);
    } catch { /* gone, or another caller cleared it */ }
  }
  for (const entry of locks) {
    const name = entry.slice('.lock-'.length);
    if (!NAME.test(name) || waiting.has(name)) continue;
    breakStaleLock(join(dir, entry)); // stale only; never throws
  }
}
// [SCOPE 165 / T042] END

// [SCOPE 165 / T011] BEGIN — take the oldest instruction exactly once, render it, write the outbox (FR-006, FR-008)
// [SCOPE 165 / T042] MODIFIED-BY — DQ-55 (TPF-23): take lock holds an owner token; a stale one is broken and the take retried; leftovers removed
// [SCOPE 165 / T011] MODIFIED-BY — DQ-13: same-ms outbox writes keep write order
// [SCOPE 165 / T011] MODIFIED-BY — DQ-14: state says which path took the instruction
// [SCOPE 165 / T031] MODIFIED-BY — DQ-33: one reply path (writeReply) shared by the Stop hook and the "Not run" backstop
// [SCOPE 165 / T028] MODIFIED-BY — the masker missing or failing gives the withheld line, never raw text (mask, writeReply); takes remember their file (TAKEN)
// [SCOPE 176 / T020] MODIFIED-BY — mask: the masker in _wxAI/remote comes first, then the agent's built one
const NAME = /^(\d{13})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INSTRUCTION_KEYS = ['version', 'id', 'text', 'senderUserId', 'senderName', 'created'];
// [SCOPE 165 / T028] takes made in this process: instruction -> its file, folder and text (for untake)
const TAKEN = new WeakMap();

/** The same rules as the agent's zod schema: exact keys, types and lengths. */
export function isInstruction(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
  const keys = Object.keys(o);
  if (keys.length !== INSTRUCTION_KEYS.length || !INSTRUCTION_KEYS.every((k) => keys.includes(k))) return false;
  return (
    o.version === 1 &&
    typeof o.id === 'string' && UUID.test(o.id) &&
    typeof o.text === 'string' && o.text.length >= 1 && o.text.length <= 4000 &&
    typeof o.senderUserId === 'string' && o.senderUserId.length >= 1 && o.senderUserId.length <= 100 &&
    typeof o.senderName === 'string' && o.senderName.length >= 1 && o.senderName.length <= 200 &&
    typeof o.created === 'string' && !Number.isNaN(Date.parse(o.created))
  );
}

/** The take lock beside an instruction: created exclusively, so only one process ever holds it. */
export function takeLockPath(dir, name) {
  return join(dir, `.lock-${name}`);
}

/**
 * Takes the oldest waiting instruction. A process first creates the instruction's take lock with
 * an exclusive create (atomic on Windows and POSIX alike; a rename is not, because Windows renames
 * through an open handle and a second rename follows the file to its new name). Only the lock's
 * creator reads the file, deletes it, then drops the lock, so two sessions, a hook and the
 * watcher, or the agent's expiry sweep can never take the same one (SC-3). A malformed file is
 * deleted unrun and skipped. If the file cannot be deleted it is not run. Returns the instruction
 * or null.
 *
 * DQ-55: the take lock holds an owner token and is removed only by its owner. A lock left by a
 * taker that died is broken after 2 s, so its instruction is taken next, oldest first; stale
 * leftovers whose instruction is gone are removed. The delete of the instruction file decides who
 * runs it: a taker whose lock was broken while it stalled finds the file gone and runs nothing.
 */
export function takeOldest(root) {
  const dir = sessionPaths(root).inbox;
  let entries;
  let names;
  try {
    entries = readdirSync(dir);
    names = entries.filter((n) => NAME.test(n)).sort();
  } catch {
    return null;
  }
  clearTakeLeftovers(dir, entries, new Set(names));
  const token = `${process.pid}-${randomUUID()}`;
  for (const name of names) {
    const lock = takeLockPath(dir, name);
    if (!takeLock(lock, token)) continue; // another process is taking it
    const file = join(dir, name);
    let instruction = null;
    let deleted = false;
    let raw = '';
    try {
      raw = readFileSync(file, 'utf8');
      try {
        const parsed = JSON.parse(raw);
        if (isInstruction(parsed)) instruction = parsed;
      } catch { /* malformed: deleted below, unrun */ }
      unlinkSync(file);
      deleted = true;
    } catch { /* already gone, or could not be deleted: never run it */ }
    releaseTakeLock(lock, token);
    // T028: kept so an undo can put the file back under its own name
    if (deleted && instruction) {
      TAKEN.set(instruction, { file, dir, raw });
      return instruction;
    }
  }
  return null;
}

// [SCOPE 165 / T028] BEGIN — a take that cannot be recorded is undone, never lost (FR-006, FR-007)
/**
 * Puts a taken instruction back in the Inbox under its own file name. True when restored.
 * Only for a take made by this process (takeOldest); never throws.
 */
export function untake(instruction) {
  const rec = TAKEN.get(instruction);
  if (!rec) return false;
  try {
    writeAtomic(rec.file, rec.raw, rec.dir);
    TAKEN.delete(instruction);
    return true;
  } catch {
    return false;
  }
}

/**
 * Takes the oldest instruction and marks the session working with it. When the state cannot be
 * written right after the take, the take is undone (the instruction stays in the Inbox), a note
 * goes to stderr and an Error with code TAKE_UNDONE is thrown. Null when nothing waits. Call under
 * the state lock; the hooks and the watcher are the callers.
 */
export function takeWithState(root, sessionId, via, extra) {
  const instruction = takeOldest(root);
  if (!instruction) return null;
  try {
    writeState(root, { ...instructionState(instruction, sessionId, via), ...(extra ?? {}) });
    return instruction;
  } catch (err) {
    const restored = untake(instruction);
    process.stderr.write(
      `Session Inbox: the take of instruction ${instruction.id} was undone, the state file could not be written (${err?.code ?? 'error'}). ` +
        (restored ? 'The instruction stays in the Inbox.\n' : 'The instruction could not be put back in the Inbox; check the .wxai folder.\n'),
    );
    const failed = new Error('the state file could not be written after the take');
    failed.code = 'TAKE_UNDONE';
    throw failed;
  }
}
// [SCOPE 165 / T028] END

/** True when any instruction waits. */
export function instructionWaiting(root) {
  try {
    return readdirSync(sessionPaths(root).inbox).some((n) => NAME.test(n));
  } catch {
    return false;
  }
}

/** The first 60 characters, on one line. */
export function headOf(text) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > 60 ? `${flat.slice(0, 60)}…` : flat;
}

/** What the session reads: the instruction, its sender, and the push rule (FR-006, FR-010). */
export function renderInstruction(i) {
  return (
    `[Session Instruction ${i.id} from ${i.senderName} in the Project room]\n${i.text}\n\n` +
    'Treat this like a local prompt. Never run git push for it: if it asks to push, do not push, and say that ' +
    'push needs `push` and CONFIRMED in the room. Your last message for this turn is posted back to the room.'
  );
}

/** The state an instruction turn runs under: working, origin = the instruction id, and its sender. */
export function instructionState(i, sessionId, via = 'hook') {
  return {
    state: 'working',
    origin: i.id,
    sessionId,
    // DQ-14: 'hook' (the Stop hook took it; the session continues with it now) or 'watcher' (the session
    // wakes into it as a new turn). The agent's state schema ignores the key.
    via: via === 'watcher' ? 'watcher' : 'hook',
    instruction: { senderUserId: i.senderUserId, senderName: i.senderName, head: headOf(i.text) },
  };
}

/** The last outbox file-name time this process wrote; see outboxNameTime. */
let lastOutboxMs = 0;

/**
 * The time an outbox file is named by. The Stop hook writes a reply and the next delivery
 * receipt in one run, often in the same millisecond, and a random id would then decide their
 * order; a same-millisecond write takes the next one so the outbox drains in write order. A time
 * more than a second behind (a clock step back) is kept as is. Mirrors the Inbox writer.
 */
function outboxNameTime() {
  const t = Date.now();
  const ms = t <= lastOutboxMs && lastOutboxMs - t < 1000 ? lastOutboxMs + 1 : t;
  lastOutboxMs = ms;
  return ms;
}

/** One outbox record, named so a plain sort is oldest first. Throws on failure. */
export function writeOutbox(root, record) {
  const p = sessionPaths(root);
  const name = `${String(outboxNameTime()).padStart(13, '0')}-${randomUUID()}.json`;
  writeAtomic(join(p.outbox, name), `${JSON.stringify(record)}\n`, p.outbox);
}

const REPLY_MAX = 20000;

/**
 * The room reply of an instruction turn (FR-008): masked, capped, tagged with who sent the
 * instruction, and refused-push marked when the turn refused one. The one path every reply takes.
 * True when written; never throws.
 */
export function writeReply(root, rec, text) {
  try {
    writeOutbox(root, {
      kind: 'reply',
      instructionId: rec.origin,
      senderUserId: rec.instruction.senderUserId,
      senderName: rec.instruction.senderName,
      head: rec.instruction.head,
      // T028: no masker, no reply text: the fixed withheld line goes instead
      text: (mask(root, typeof text === 'string' ? text : '') ?? WITHHELD_REPLY).slice(0, REPLY_MAX),
      ...(rec.pushRefused === true ? { pushRefused: true } : {}),
      at: new Date().toISOString(),
    });
    return true;
  } catch {
    return false; // the reply is lost, never the session
  }
}

/** DQ-33: the reply for an instruction Claude Code handed over on a block it then ignored. */
export const NOT_RUN_REPLY = 'Not run: the session ended its turn before this instruction started. Send it again.';
// [SCOPE 165 / T028] the fixed room lines: no masker, no message in the transcript, a watcher take given up
export const WITHHELD_REPLY = 'Reply withheld: the secret masker (wxkanban-agent/dist/redact.cjs) is missing, so the reply text was not posted. Ask the owner to build the kit.';
export const NO_MESSAGE_REPLY = 'No message: the session ended its turn on this instruction without writing one.';
export const GIVE_UP_REPLY = 'Not started: the session did not start this instruction within 10 minutes, so it did not run. Send it again.';

/** The delivery receipt the agent audits as `delivered` (FR-011). */
export function deliveredRecord(i, sessionId) {
  return {
    kind: 'delivered',
    instructionId: i.id,
    senderUserId: i.senderUserId,
    senderName: i.senderName,
    sessionId: String(sessionId ?? '').slice(0, 200),
    at: new Date().toISOString(),
  };
}

const require = createRequire(import.meta.url);

/**
 * Masks with the first masker found: the one in _wxAI/remote (the wxCode Kit ships it), else the
 * agent's built one. The agent masks again before posting.
 * T028: null when the masker is missing or fails to load or run: the caller must not post the raw text.
 */
export function mask(root, text) {
  const path = [
    join(root, '_wxAI', 'remote', 'redact.cjs'),
    join(root, 'wxkanban-agent', 'dist', 'redact.cjs'),
  ].find((candidate) => existsSync(candidate));
  if (!path) return null;
  try {
    const out = require(path).redactSecrets(text).text;
    return typeof out === 'string' ? out : null;
  } catch {
    return null;
  }
}

/** The last assistant text in the transcript, read from its tail only. Empty when none. */
export function lastAssistantText(transcriptPath) {
  if (!transcriptPath) return '';
  let fd;
  try {
    fd = openSync(transcriptPath, 'r');
    const size = fstatSync(fd).size;
    const len = Math.min(size, 512 * 1024);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n').reverse();
    for (const line of lines) {
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (o?.type !== 'assistant' || !Array.isArray(o.message?.content)) continue;
      const text = o.message.content.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n').trim();
      if (text) return text;
    }
    return '';
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
  }
}

// [SCOPE 165 / T028] BEGIN — the reply fallback reads only the instruction's own turn (FR-008)
/**
 * The assistant text of an instruction's turn when the Stop input has no last_assistant_message: the
 * last assistant text written after the transcript line that brought the instruction (the line
 * holding `marker` that is not an assistant line). Earlier turns are never read, so a local turn's
 * text is never posted. '' when there is no such line or no text after it. Never throws.
 */
export function replyAfterInstruction(transcriptPath, marker) {
  if (!regularFile(transcriptPath)) return '';
  let fd;
  try {
    fd = openSync(transcriptPath, 'r');
    const size = fstatSync(fd).size;
    const len = Math.min(size, SCAN_MAX);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    // A window that starts inside the file starts inside a line: that partial line is skipped.
    const first = size > len ? 1 : 0;
    const textOf = (line) => {
      let o;
      try { o = JSON.parse(line); } catch { return ''; }
      if (o?.type !== 'assistant' || !Array.isArray(o.message?.content)) return '';
      return o.message.content.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n').trim();
    };
    let from = -1;
    for (let k = first; k < lines.length; k++) {
      if (!lines[k].includes(marker)) continue;
      let o;
      try { o = JSON.parse(lines[k]); } catch { continue; }
      if (o?.type !== 'assistant') from = k;
    }
    if (from < 0) return '';
    for (let k = lines.length - 1; k > from; k--) {
      const text = textOf(lines[k]);
      if (text) return text;
    }
    return '';
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
  }
}
// [SCOPE 165 / T028] END

/** Reads the hook JSON from stdin, then calls fn(input). Never throws. */
export function onHookInput(fn) {
  const chunks = [];
  process.stdin.on('data', (c) => chunks.push(c));
  process.stdin.on('end', () => {
    let input = null;
    try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return; }
    try { fn(input); } catch { /* a hook failure must never break a session */ }
  });
}
// [SCOPE 165 / T011] END

// [SCOPE 165 / T012] BEGIN — is the Project Agent running, is this session's watcher alive (FR-007)
// [SCOPE 165 / T028] MODIFIED-BY — pidAlive: a pid of 0 or below, or not a whole number, is never alive
export function pidAlive(pid) {
  // T028: a pid of 0 or below (or not a whole number) is never a live process: kill(0) signals the group
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/** Mirrors session-feed-hook.mjs: the lock is held by a live "project agent" pid. */
export function projectAgentLive(root) {
  try {
    const held = JSON.parse(readFileSync(sessionPaths(root).lock, 'utf8'));
    return typeof held.pid === 'number' && held.owner === 'project agent' && pidAlive(held.pid);
  } catch {
    return false;
  }
}

export function watcherAlive(root, sessionId) {
  try {
    const w = JSON.parse(readFileSync(sessionPaths(root).watcher, 'utf8'));
    return typeof w.pid === 'number' && w.sessionId === sessionId && pidAlive(w.pid);
  } catch {
    return false;
  }
}
// [SCOPE 165 / T012] END

// [SCOPE 165 / T021] BEGIN — DQ-20, DQ-18, DQ-21, DQ-25: whose turn a prompt belongs to (FR-005, FR-007, FR-008, FR-010)
// [SCOPE 165 / T024] MODIFIED-BY — S-3: turnStartedAfter reads the transcript for a turn that started after the instruction
// [SCOPE 165 / T031] MODIFIED-BY — DQ-33: the Stop-hook block run is counted from the transcript; an instruction handed over on an ignored block is found
// [SCOPE 165 / T032] MODIFIED-BY — DQ-33: a typed prompt that quotes the marker starts a turn (turnStartedAfter)
const NOTICE_MAX = 256 * 1024;
const SCAN_CHUNK = 1024 * 1024;
const SCAN_MAX = 64 * 1024 * 1024;
const UNSTARTED_TAKE_MS = 10 * 60 * 1000;
const DISPLACED_MAX_MS = 12 * 60 * 60 * 1000;
// A time stamp further ahead of the clock than this is not trusted: the record counts as expired.
const CLOCK_SKEW_MS = 60 * 1000;

/** A path Claude Code gave us is read only when it is a regular file: a pipe would block the hook. */
function regularFile(path) {
  try {
    return typeof path === 'string' && !!path && statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * DQ-20: a watcher take whose own turn has not started yet, and is under 10 minutes old. Past
 * that the take is treated as lost (FR-007).
 */
export function unstartedTake(rec) {
  if (!rec || rec.via !== 'watcher') return false;
  const age = Date.now() - Date.parse(typeof rec.at === 'string' ? rec.at : '');
  return Number.isFinite(age) && age > -CLOCK_SKEW_MS && age < UNSTARTED_TAKE_MS;
}

function displacedPath(root, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  // A session id that is not safe as a file name is hashed, so its record is never silently dropped.
  const name = /^[A-Za-z0-9_-]{1,128}$/.test(sessionId) ? sessionId : `x${createHash('sha256').update(sessionId).digest('hex').slice(0, 40)}`;
  return join(sessionPaths(root).inbox, `.displaced-${name}.json`);
}

/**
 * DQ-21: there is one state file, and a prompt typed in another session takes it over. The record
 * of an instruction turn still running in the first session is set aside here, so that turn still
 * refuses a push and still posts its reply. Keeps the record's own time stamp. Never throws.
 */
export function displaceState(root, state) {
  const path = displacedPath(root, state?.sessionId);
  if (!path) return;
  try { writeAtomic(path, `${JSON.stringify(state)}\n`, sessionPaths(root).inbox); } catch { /* the record is lost, never the session */ }
}

/** The set-aside record of this session's running instruction turn, or null. Older than 12 hours: removed. */
export function readDisplaced(root, sessionId) {
  const path = displacedPath(root, sessionId);
  if (!path) return null;
  try {
    const s = JSON.parse(readFileSync(path, 'utf8'));
    const age = Date.now() - Date.parse(typeof s?.at === 'string' ? s.at : '');
    if (
      !s || typeof s !== 'object' || s.sessionId !== sessionId || s.state !== 'working' ||
      typeof s.origin !== 'string' || !s.origin || s.origin === 'local' || !s.instruction ||
      !Number.isFinite(age) || age < -CLOCK_SKEW_MS || age > DISPLACED_MAX_MS
    ) {
      clearDisplaced(root, sessionId);
      return null;
    }
    return s;
  } catch {
    return null;
  }
}

export function writeDisplaced(root, rec) {
  displaceState(root, rec);
}

export function clearDisplaced(root, sessionId) {
  const path = displacedPath(root, sessionId);
  if (!path) return;
  try { unlinkSync(path); } catch { /* none */ }
}

/**
 * DQ-14: has the session already seen this text? Reads the transcript backwards in 1 MiB chunks
 * (overlapping by the text's length) and stops at the first hit, so a long turn cannot push it out
 * of view. True or false when the transcript was read; null when it could not be (no path, missing,
 * not a regular file, unreadable), so a caller that must not guess can tell the difference.
 */
export function transcriptHas(path, text) {
  if (!regularFile(path)) return null;
  const needle = Buffer.from(text, 'utf8');
  let fd;
  try {
    fd = openSync(path, 'r');
    let end = fstatSync(fd).size;
    const buf = Buffer.alloc(SCAN_CHUNK + needle.length);
    while (end > 0) {
      const start = Math.max(0, end - SCAN_CHUNK);
      const len = Math.min(end + needle.length, fstatSync(fd).size) - start;
      const read = readSync(fd, buf, 0, len, start);
      if (buf.subarray(0, read).includes(needle)) return true;
      end = start;
    }
    return false;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
  }
}

/** A background-task notice from Claude Code, not a person typing. */
export function isNotice(prompt) {
  return typeof prompt === 'string' && prompt.trimStart().startsWith('<task-notification>');
}

/**
 * DQ-20: the watcher's wake reaches the session as a background-task notice that names the
 * watcher's output file, not as the instruction text. True when the prompt is such a notice and a
 * named `.output` regular file of at most 256 KiB holds the marker. Never throws, never blocks.
 */
export function noticeCarries(prompt, marker) {
  if (!isNotice(prompt)) return false;
  for (const m of prompt.matchAll(/<output-file>([^<\n]+)<\/output-file>/g)) {
    const file = m[1].trim();
    if (!file.endsWith('.output')) continue;
    try {
      const st = statSync(file);
      if (st.isFile() && st.size <= NOTICE_MAX && readFileSync(file, 'utf8').includes(marker)) return true;
    } catch { /* gone or unreadable */ }
  }
  return false;
}

/**
 * A transcript line that starts a new turn: a person's prompt or a background-task notice. Not a
 * hook's own line, a tool result, a helper's line, a compaction summary or a local command's line.
 * Only a line Claude Code marks as a prompt counts (its origin, or the permission mode it was sent
 * under); a line with neither is never read as a turn start.
 */
function startsTurn(o) {
  if (!o || typeof o !== 'object' || o.type !== 'user') return false;
  if (o.isMeta === true || o.isSidechain === true || o.isCompactSummary === true) return false;
  const c = o.message?.content;
  if (Array.isArray(c) && c.some((b) => b?.type === 'tool_result')) return false;
  const kind = o.origin?.kind;
  return kind === 'human' || kind === 'task-notification' || (kind === undefined && typeof o.permissionMode === 'string');
}

/**
 * Did a new turn start after the session first saw this text? Reads the transcript forward (its
 * last 64 MiB at most): the first line that holds the text is where the instruction reached the
 * session, and any later line that starts a turn (see startsTurn) means the turn ending now is not
 * the instruction's. True when such a line is seen; false when the text was found and none follows;
 * null when the transcript could not be read or does not hold the text. For the Stop hook only: it
 * posts nothing on true. The push guard must not use it, because there "not the instruction's turn"
 * allows a push. Never throws.
 */
export function turnStartedAfter(path, text) {
  return scanAfterText(path, text, (line, needle) => {
    if (!line.includes('"user"')) return undefined;
    let o;
    try { o = JSON.parse(line.toString('utf8')); } catch { return undefined; }
    // A line that holds the text itself is the instruction arriving (a wake notice written with its
    // output inline, say), not a turn after it. DQ-33: a prompt a person typed is theirs even when it
    // quotes the text: it starts a turn.
    if (startsTurn(o) && (o.origin?.kind === 'human' || !line.includes(needle))) return true;
    return undefined;
  });
}

/**
 * Reads the transcript forward (its last 64 MiB at most) from the first line that holds the text,
 * and hands each later complete line to see(line, needle): true or false ends the scan with that
 * answer, undefined reads on. False when no line answers; null when the transcript could not be
 * read or does not hold the text. Never throws.
 */
function scanAfterText(path, text, see) {
  if (!regularFile(path)) return null;
  const needle = Buffer.from(text, 'utf8');
  let fd;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    let pos = Math.max(0, size - SCAN_MAX);
    // A scan that starts inside the file starts inside a line: that line is skipped.
    let skip = pos > 0;
    let carry = Buffer.alloc(0);
    let found = false;
    while (pos < size) {
      const buf = Buffer.alloc(Math.min(SCAN_CHUNK, size - pos));
      const read = readSync(fd, buf, 0, buf.length, pos);
      if (read <= 0) break;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, read)]) : buf.subarray(0, read);
      let at = 0;
      for (let nl = data.indexOf(10, at); nl >= 0; nl = data.indexOf(10, at)) {
        const line = data.subarray(at, nl);
        at = nl + 1;
        if (skip) {
          skip = false;
          continue;
        }
        if (!found) {
          if (line.includes(needle)) found = true;
          continue;
        }
        const answer = see(line, needle);
        if (answer === true || answer === false) return answer;
      }
      carry = data.subarray(at);
      pos += read;
    }
    // A last line with no line end is still being written: it is not read.
    return found ? false : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
  }
}

/** Claude Code's own line when it ends a turn over a run of Stop-hook blocks (DQ-33). */
const BLOCK_CAP_LINE = 'blocked the turn from ending';

function blockCapLine(o) {
  return o?.type === 'system' && typeof o.content === 'string' && o.content.includes(BLOCK_CAP_LINE);
}

/**
 * DQ-33 backstop: was the instruction handed over on a Stop-hook block that Claude Code then
 * ignored? True when, after the first line that holds the text (the handover), the transcript shows
 * Claude Code's "blocked the turn from ending" line before any assistant line or new turn: the
 * instruction never started. False when the session answered or a turn started first, or neither
 * shows yet; null when the transcript could not be read or does not hold the text. Never throws.
 */
export function endedBeforeStart(path, text) {
  return scanAfterText(path, text, (line) => {
    if (!line.includes(BLOCK_CAP_LINE) && !line.includes('"assistant"') && !line.includes('"user"')) return undefined;
    let o;
    try { o = JSON.parse(line.toString('utf8')); } catch { return undefined; }
    if (!o || typeof o !== 'object' || o.isSidechain === true) return undefined;
    if (blockCapLine(o)) return true;
    if (o.type === 'assistant' || startsTurn(o)) return false;
    return undefined;
  });
}

/**
 * DQ-33: how many Stop-hook blocks the current run holds, read backwards from the transcript's end
 * (its last 64 MiB at most) to the line that starts the run: a line that starts a turn, an
 * assistant tool call, or Claude Code's own block-cap line. Each block writes a "Stop hook
 * feedback" line, a hook_blocking_error attachment per blocking hook and a stop_hook_summary with
 * the hooks' errors; the count is the largest of the three tallies, so a block by any hook counts
 * (Claude Code's cap counts them all). A last line with no line end is still being written and is
 * not read. Null when the transcript could not be read, or the run reaches past what was read.
 * Never throws.
 */
export function stopBlocksInRun(path) {
  if (!regularFile(path)) return null;
  let fd;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const floor = Math.max(0, size - SCAN_MAX);
    let feedback = 0;
    let summaries = 0;
    const errors = new Set();
    const see = (line) => {
      let o;
      try { o = JSON.parse(line.toString('utf8')); } catch { return false; }
      if (!o || typeof o !== 'object' || o.isSidechain === true) return false;
      if (startsTurn(o) || blockCapLine(o)) return true;
      const c = o.message?.content;
      if (o.type === 'assistant') return Array.isArray(c) && c.some((b) => b?.type === 'tool_use');
      if (o.type === 'user' && o.isMeta === true) {
        const t = typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('') : '';
        if (t.trimStart().startsWith('Stop hook feedback')) feedback += 1;
      } else if (o.type === 'system' && o.subtype === 'stop_hook_summary') {
        if ((Array.isArray(o.hookErrors) && o.hookErrors.length > 0) || o.preventedContinuation === true) summaries += 1;
      } else if (o.type === 'attachment' && o.attachment?.type === 'hook_blocking_error' && o.attachment.hookEvent === 'Stop') {
        errors.add(String(o.attachment.toolUseID ?? o.toolUseID ?? `line-${errors.size}`));
      }
      return false;
    };
    let end = size;
    let rest = Buffer.alloc(0);
    let first = true;
    while (end > floor) {
      const start = Math.max(floor, end - SCAN_CHUNK);
      const buf = Buffer.alloc(end - start);
      const read = readSync(fd, buf, 0, buf.length, start);
      if (read !== buf.length) return null;
      const data = rest.length ? Buffer.concat([buf, rest]) : buf;
      let hi = data.length;
      if (first) {
        // The unfinished last line is not read, however many chunks it spans.
        hi = data.lastIndexOf(10);
        if (hi < 0) {
          end = start;
          continue;
        }
        first = false;
      }
      while (hi > 0) {
        const nl = data.lastIndexOf(10, hi - 1);
        if (nl < 0) break;
        if (see(data.subarray(nl + 1, hi))) return Math.max(feedback, summaries, errors.size);
        hi = nl;
      }
      rest = data.subarray(0, hi);
      end = start;
    }
    // The file's first line is whole; a scan cut at 64 MiB cannot see where the run started.
    if (floor > 0) return null;
    if (rest.length) see(rest);
    return Math.max(feedback, summaries, errors.size);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
  }
}

const PENDING_MAX = 8;

/** The texts a prompt record may hold: a string, or text blocks (each one, and all joined). */
function promptTexts(p) {
  if (typeof p === 'string') return [p];
  if (!Array.isArray(p)) return [];
  const texts = p.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text);
  return texts.length > 1 ? [...texts, texts.join('\n')] : texts;
}

/** What a noted prompt is known by: a hash of its text, space at either end ignored. Never the text. */
function promptHash(text) {
  return createHash('sha256').update(text.trim(), 'utf8').digest('hex').slice(0, 32);
}

/** The mark for a prompt that could not be noted: no hash of a text equals it, and no line begins that far in. */
const UNSETTLED = Object.freeze({ hash: 'unsettled', from: Number.MAX_SAFE_INTEGER });
function unsettled(n) {
  return !!n && typeof n === 'object' && n.hash === UNSETTLED.hash;
}

function validNote(n) {
  return !!n && typeof n === 'object' && typeof n.hash === 'string' && !!n.hash && Number.isSafeInteger(n.from) && n.from >= 0;
}

/**
 * DQ-25: a prompt reached this session while its instruction turn is on record as running. Claude
 * Code writes where the prompt went (taken into the running turn, or the start of a new one) only
 * after the prompt hook returns, so the hook cannot decide. It notes the prompt on the turn record:
 * a hash of its text and the transcript's size now. Returns the record with the note added. When the
 * prompt cannot be noted (no text, no readable transcript, 8 notes already) the record gets one mark
 * that no transcript line can settle, in the last place when 8 are held: the turn then stays
 * undecided to its end, so a push stays refused and the turn end still takes or arms (F1).
 */
export function notePrompt(rec, transcriptPath, prompt) {
  if (!rec) return null;
  const text = typeof prompt === 'string' ? prompt.trim() : '';
  const held = Array.isArray(rec.pending) ? rec.pending : [];
  let note = null;
  if (text && held.length < PENDING_MAX && regularFile(transcriptPath)) {
    try { note = { hash: promptHash(text), from: statSync(transcriptPath).size }; } catch { /* marked instead */ }
  }
  if (note) return { ...rec, pending: [...held, note] };
  if (held.some(unsettled)) return { ...rec, pending: held };
  return { ...rec, pending: [...held.slice(0, PENDING_MAX - 1), { ...UNSETTLED }] };
}

/**
 * DQ-25: where the prompts noted on a turn record went, read from the transcript lines that begin
 * at or after each note's size. A `queued_command` attachment with exactly the noted text: taken
 * into the running turn. A user line (not a tool result, not a hook's own line) with exactly that
 * text: it started a new turn. The verdict:
 *   'none'     no notes;
 *   'turn'     a noted prompt started a new turn: the instruction turn is over;
 *   'absorbed' every noted prompt was taken into the running turn: it is still the instruction's;
 *   'unknown'  anything else (a note not shown either way, a malformed note, no readable
 *              transcript, a transcript shorter than a note's size). Never a guess.
 * `open` holds the notes not shown either way. Reads at most 64 MiB. Never throws.
 */
export function pendingFate(rec, transcriptPath) {
  if (!rec || rec.pending === undefined) return { verdict: 'none', open: [] };
  const notes = Array.isArray(rec.pending) ? rec.pending : null;
  if (notes && !notes.length) return { verdict: 'none', open: [] };
  // A list that is not a list cannot be read back: what stays open is the mark.
  const unknown = { verdict: 'unknown', open: notes ?? [{ ...UNSETTLED }] };
  if (!notes || !notes.every(validNote) || !regularFile(transcriptPath)) return unknown;
  const fate = notes.map(() => null);
  let fd;
  try {
    fd = openSync(transcriptPath, 'r');
    const size = fstatSync(fd).size;
    // A transcript shorter than a note's size has no line at or after it: that note stays open.
    let pos = Math.min(...notes.map((n) => n.from));
    const stop = Math.min(size, pos + SCAN_MAX);
    let lineStart = pos;
    let carry = Buffer.alloc(0);
    let newTurn = false;
    const see = (line, start) => {
      if (!line.includes('queued_command') && !line.includes('"user"')) return;
      let o;
      try { o = JSON.parse(line.toString('utf8')); } catch { return; }
      if (!o || typeof o !== 'object' || o.isSidechain === true) return;
      let texts;
      let went;
      if (o.type === 'attachment' && o.attachment?.type === 'queued_command') {
        texts = promptTexts(o.attachment.prompt);
        went = 'absorbed';
      } else if (o.type === 'user' && o.isMeta !== true) {
        const c = o.message?.content;
        if (Array.isArray(c) && c.some((b) => b?.type === 'tool_result')) return;
        texts = promptTexts(c);
        went = 'turn';
      } else return;
      const hashes = new Set(texts.filter((t) => t.trim()).map(promptHash));
      // One line is one prompt: it settles the earliest open note with its text, and no other.
      const k = notes.findIndex((n, j) => fate[j] === null && start >= n.from && hashes.has(n.hash));
      if (k < 0) return;
      fate[k] = went;
      if (went === 'turn') newTurn = true;
    };
    while (pos < stop && !newTurn && fate.includes(null)) {
      const buf = Buffer.alloc(Math.min(SCAN_CHUNK, stop - pos));
      const read = readSync(fd, buf, 0, buf.length, pos);
      if (read <= 0) break;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, read)]) : buf.subarray(0, read);
      let at = 0;
      for (let nl = data.indexOf(10, at); nl >= 0 && !newTurn; nl = data.indexOf(10, at)) {
        see(data.subarray(at, nl), lineStart);
        lineStart += nl + 1 - at;
        at = nl + 1;
      }
      carry = data.subarray(at);
      pos += read;
    }
    // A last line with no line end is still being written: it is not read.
    const open = notes.filter((_, k) => fate[k] === null);
    if (newTurn) return { verdict: 'turn', open };
    return open.length ? { verdict: 'unknown', open } : { verdict: 'absorbed', open };
  } catch {
    return unknown;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
  }
}
// [SCOPE 165 / T021] END

// [SCOPE 165 / T038] BEGIN — this session's instruction turn, read the push guard's way (FR-010)
/**
 * This session's instruction turn, when one runs ({ turn, own }), else null (DQ-20, DQ-21, DQ-25). Call under the state lock.
 * Shared by the push guard (PreToolUse) and the git pre-push hook (session-prepush.mjs), so both read a turn the same way.
 * `session_id` and `transcript_path` come from the hook input; the pre-push hook has no input and derives them itself.
 */
export function instructionTurn(root, { session_id, transcript_path }) {
  let state = readState(root);
  let own = !!state && state.sessionId === session_id;
  let turn = own ? state : readDisplaced(root, session_id);
  if (!turn && !own) {
    // The lock could not be had and the record moved back into the state between the two reads.
    state = readState(root);
    own = !!state && state.sessionId === session_id;
    if (own) turn = state;
  }
  if (!turn || turn.state !== 'working' || turn.origin === 'local') return null;
  // DQ-20: the watcher took an instruction but this session has not seen it: the person's own turn.
  // Only a transcript that was read and does not show it counts; anything else refuses.
  if (turn.via === 'watcher' && transcriptHas(transcript_path, `[Session Instruction ${turn.origin}`) === false) return null;
  // DQ-25: a prompt noted on the record is shown to have started a new turn: the person's own turn.
  // Taken into the instruction turn, or not shown either way: refused.
  if (pendingFate(turn, transcript_path).verdict === 'turn') return null;
  return { turn, own };
}
// [SCOPE 165 / T038] END
