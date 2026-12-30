// Context Engine: with two copies installed, each hook acts once (SCOPE-093 FR-027; plan P3).
//
// A repo can have the engine twice: its own copy from the kit, and the one in the developer's
// profile. Claude Code then starts both hook files, side by side. The first to put its mark in the
// session's folder acts; the other ends with no output. With one copy no mark is written.
//
// A tool call has an id, so its mark is for that call. The other events have none: there a mark is
// good for a few seconds, longer than the two starts can lie apart, and the copy that made it may
// act again. When a mark cannot be written the copy acts: twice is better than never.

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDir, globalEngineDir, pathId, profileDir, sessionDir } from './paths.mjs';
import { ENGINE_DIR } from './tamper.mjs';

// [SCOPE 093 / T033] BEGIN — how long marks count
const EVENT_MS = 15_000;
const TOOL_KEPT_MS = 60_000;
const LOCK_TRIES = 50;
const LOCK_WAIT_MS = 10;
// [SCOPE 093 / T033] END

// [SCOPE 093 / T033] BEGIN — the other engine copy that can act on this repo: the repo's own, or the one in the profile
export function otherCopies(root, env = process.env) {
  const here = realpathSync(ENGINE_DIR);
  return [join(root, '_wxAI', 'engine'), globalEngineDir(profileDir(env))].filter((dir) => existsSync(join(dir, 'hooks')) && realpathSync(dir) !== here);
}
// [SCOPE 093 / T033] END

// [SCOPE 093 / T033] BEGIN — one tool call: the first to create the file has it
function claimCall(dir, name, owner) {
  const file = join(dir, name);
  try {
    writeFileSync(file, owner, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    return readFileSync(file, 'utf8') === owner;
  }
}
// [SCOPE 093 / T033] END

// [SCOPE 093 / T033] BEGIN — an event without an id: looked at and marked under a short lock
function claimEvent(dir, event, owner) {
  const file = join(dir, `${event}.json`);
  const lock = join(dir, `${event}.lock`);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let tries = 0; ; tries++) {
    try {
      mkdirSync(lock);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // Held far longer than the few lines below take: its owner is gone.
      if (tries >= LOCK_TRIES) break;
      Atomics.wait(pause, 0, 0, LOCK_WAIT_MS);
    }
  }
  try {
    let mark = null;
    try {
      mark = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      /* no mark yet */
    }
    const now = Date.now();
    if (mark && mark.owner !== owner && Math.abs(now - mark.at) < EVENT_MS) return false;
    writeFileSync(file, JSON.stringify({ owner, at: now }), { mode: 0o600 });
    return true;
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}
// [SCOPE 093 / T033] END

// [SCOPE 093 / T033] BEGIN — marks of tool calls that are over
function removeOldCalls(dir) {
  for (const name of readdirSync(dir)) {
    if (!/^(?:Pre|Post)ToolUse-/.test(name)) continue;
    const file = join(dir, name);
    if (Date.now() - statSync(file).mtimeMs > TOOL_KEPT_MS) rmSync(file, { force: true });
  }
}
// [SCOPE 093 / T033] END

// [SCOPE 093 / T033] BEGIN — may this copy act on this event?
export function mayAct(event, { root, sessionId, toolUseId }, env = process.env) {
  try {
    if (!sessionId || !otherCopies(root, env).length) return true;
    const dir = join(sessionDir(root, sessionId, env), 'claims');
    const owner = pathId(ENGINE_DIR);
    const tool = event === 'PreToolUse' || event === 'PostToolUse';
    if (tool && !toolUseId) return true;
    ensurePrivateDir(dir, env);
    if (tool) return claimCall(dir, `${event}-${pathId(`/${toolUseId}`)}`, owner);
    const mine = claimEvent(dir, event, owner);
    if (mine && event === 'Stop') removeOldCalls(dir);
    return mine;
  } catch {
    return true;
  }
}
// [SCOPE 093 / T033] END
