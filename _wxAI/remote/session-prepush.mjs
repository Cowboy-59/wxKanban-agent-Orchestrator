#!/usr/bin/env node
// [SCOPE 165 / T038] BEGIN — git pre-push hook: second layer under the push guard (FR-010, DQ-31)
//
// Git runs this for every push, however the push was started (a script, a profile alias, a
// `git-<name>` program), so it covers what the command-line reader cannot. It refuses (exit 1, one
// line on stderr) a push made from a Claude Code session whose current turn runs a Session
// Instruction from the room. The turn is read with the push guard's own reading (instructionTurn in
// session-inbox-lib.mjs), under the state lock; nothing is written.
//
// Rules:
//   no CLAUDE_CODE_SESSION_ID (a person's own terminal)  allow
//   no state file                                        allow
//   (WXAI_REMOTE is not an exemption: `WXAI_REMOTE=1 sh ./push.sh` must not slip past this layer)
//   state file exists but cannot be parsed               refuse (a session id is present)
//   this session runs an instruction turn                refuse
//   otherwise                                            allow
//
// The hook has no hook input, so the session transcript is located the way Claude Code stores it:
// <claude config dir>/projects/<project dir slug>/<session id>.jsonl, the slug being the project root
// with every character that is not a letter or digit replaced by "-". With no readable transcript,
// the push guard's rules refuse, as they do.
//
// Known limit: `git push --no-verify` skips git hooks. The push guard still refuses that command line.
// Plain Node ESM, no dependencies. Stdin is not read (git passes ref lines to pre-push; the bump logic
// that follows reads them).

import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HOOK_LOCK_WAIT_MS, instructionTurn, readState, sessionPaths, withStateLock } from './session-inbox-lib.mjs';

const REASON_TURN = 'Push refused: this session runs a Session Instruction turn from the room, and a push from it needs `push` and CONFIRMED in the room.';
const REASON_UNREADABLE = 'Push refused: the session state file (.wxai/session-state.json) cannot be read, so this push cannot be shown not to be a Session Instruction turn.';
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The git top level (git runs hooks from the repo root), else the working directory. */
function projectRoot() {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, windowsHide: true }).trim();
    return top || process.cwd();
  } catch {
    return process.cwd();
  }
}

/**
 * Claude Code's project folder name for a root. Copied from encodeProjectDir in _wxAI/routing/redrive-log.mjs
 * (keep the two in step): every character that is not a letter or digit becomes "-", and the first
 * character is lower-cased, so a Windows root such as C:\Users\x maps to c--Users-x.
 */
export function encodeProjectDir(root) {
  return root.replace(/[^a-zA-Z0-9]/g, '-').replace(/^./, (c) => c.toLowerCase());
}

/** Claude Code's transcript for this session: <config dir>/projects/<encoded root>/<session id>.jsonl. Null when the id is not a safe file name. */
export function transcriptPath(root, sessionId) {
  if (!SESSION_ID.test(sessionId)) return null;
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  return join(configDir, 'projects', encodeProjectDir(root), `${sessionId}.jsonl`);
}

/** True when the state file is there (or cannot be looked at for a reason other than missing). */
function stateExists(path) {
  try {
    statSync(path);
    return true;
  } catch (err) {
    return err?.code !== 'ENOENT';
  }
}

/** The refusal reason, or null to allow the push. */
function refusal() {
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID;
  if (!sessionId) return null;
  const root = projectRoot();
  const statePath = sessionPaths(root).state;
  let reason = null;
  withStateLock(root, () => {
    if (!stateExists(statePath)) return;
    if (!readState(root)) {
      reason = REASON_UNREADABLE;
      return;
    }
    if (instructionTurn(root, { session_id: sessionId, transcript_path: transcriptPath(root, sessionId) })) reason = REASON_TURN;
  }, { waitMs: HOOK_LOCK_WAIT_MS });
  return reason;
}

/** Runs the check as the git hook (or by hand); exported pieces are for the tests. */
export function runPrePush() {
  let reason;
  try {
    reason = refusal();
  } catch {
    // Anything unexpected on a session push is a refusal: the state could not be shown to allow it.
    reason = process.env.CLAUDE_CODE_SESSION_ID ? REASON_UNREADABLE : null;
  }
  if (reason) {
    process.stderr.write(`${reason}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('_wxAI/remote/session-prepush.mjs')) runPrePush();
// [SCOPE 165 / T038] END
