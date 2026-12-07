// SPEC-165 — the Developer Session's half of the Room Session Line: shared by the claim hook, the
// inbox Stop hook, the idle watcher and the push guard. Plain Node ESM, no dependencies, no
// network, no database, never touches .env. Every function is synchronous and never throws to its
// caller unless it says so: a hook failure must never break a session.
//
// The file shapes match wxkanban-agent/apps/remote-bridge/src/session-inbox.ts (zod there, a
// hand-written check here, because hooks carry no dependencies).

import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, openSync, readSync, closeSync, fstatSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

// [SCOPE 165 / T010] BEGIN — paths, the Inbox Claim and the session state file (FR-003, FR-005)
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
export function writeState(root, state) {
  const p = sessionPaths(root);
  const body = { ...state, at: new Date().toISOString() };
  writeAtomic(p.state, `${JSON.stringify(body)}\n`, p.wxai);
}
// [SCOPE 165 / T010] END

// [SCOPE 165 / T011] BEGIN — take the oldest instruction exactly once, render it, write the outbox (FR-006, FR-008)
const NAME = /^(\d{13})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INSTRUCTION_KEYS = ['version', 'id', 'text', 'senderUserId', 'senderName', 'created'];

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
 */
export function takeOldest(root) {
  const dir = sessionPaths(root).inbox;
  let names;
  try {
    names = readdirSync(dir).filter((n) => NAME.test(n)).sort();
  } catch {
    return null;
  }
  for (const name of names) {
    const lock = takeLockPath(dir, name);
    try {
      closeSync(openSync(lock, 'wx'));
    } catch {
      continue; // another process is taking it
    }
    const file = join(dir, name);
    let instruction = null;
    let deleted = false;
    try {
      const raw = readFileSync(file, 'utf8');
      try {
        const parsed = JSON.parse(raw);
        if (isInstruction(parsed)) instruction = parsed;
      } catch { /* malformed: deleted below, unrun */ }
      unlinkSync(file);
      deleted = true;
    } catch { /* already gone, or could not be deleted: never run it */ }
    try { unlinkSync(lock); } catch { /* best effort */ }
    if (deleted && instruction) return instruction;
  }
  return null;
}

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
export function instructionState(i, sessionId) {
  return {
    state: 'working',
    origin: i.id,
    sessionId,
    instruction: { senderUserId: i.senderUserId, senderName: i.senderName, head: headOf(i.text) },
  };
}

/** One outbox record, named so a plain sort is oldest first. Throws on failure. */
export function writeOutbox(root, record) {
  const p = sessionPaths(root);
  const name = `${String(Date.now()).padStart(13, '0')}-${randomUUID()}.json`;
  writeAtomic(join(p.outbox, name), `${JSON.stringify(record)}\n`, p.outbox);
}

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

/** Masks with the kit's own redactor when it is built; the agent masks again before posting. */
export function mask(root, text) {
  const path = join(root, 'wxkanban-agent', 'dist', 'redact.cjs');
  if (!existsSync(path)) return text;
  try {
    return require(path).redactSecrets(text).text;
  } catch {
    return text;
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
export function pidAlive(pid) {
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
