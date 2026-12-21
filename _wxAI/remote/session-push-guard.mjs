#!/usr/bin/env node
// [SCOPE 165 / T015] BEGIN — PreToolUse (Bash) push guard for Session Instruction turns (FR-010)
// [SCOPE 165 / T022] MODIFIED-BY — DQ-22/S-2: reads the command line (session-push-match.mjs); covers Bash, Monitor and PowerShell; a command that cannot be read is refused
// [SCOPE 165 / T021] MODIFIED-BY — DQ-20/DQ-21/DQ-25: a prompt noted on the record that started a new turn makes the turn the person's own; a turn that has not seen an unstarted watcher take is the person's own; a set-aside turn record still refuses; looked up under the state lock
// [SCOPE 165 / T030] MODIFIED-BY — fails closed, state read first (DQ-33)
// [SCOPE 165 / T034] MODIFIED-BY — no state write without the lock; a reader that throws is unclear (DQ-37)
// [SCOPE 165 / T036] MODIFIED-BY — a failed read of the git aliases is unclear, not "no aliases" (DQ-41)
// [SCOPE 165 / T028] MODIFIED-BY — fails closed when no project folder with .wxai/ resolves, or the state file exists but does not parse; a push, or a command not readable as not one, is refused there
// [SCOPE 165 / T038] MODIFIED-BY — the turn reading (instructionTurn) moved to session-inbox-lib.mjs, shared with the git pre-push hook (FR-010)
//
// While this session's turn runs a Session Instruction from the room, a command that runs
// `git push` is refused, and the state notes it so the reply posted to the room says push needs
// `push` and CONFIRMED in the room. Every tool that takes a shell command line is covered (Bash,
// Monitor, PowerShell). The command line is read the way a shell reads it (session-push-match.mjs),
// not matched as text: quoting, substitutions, `sh -c` text, here-documents and git aliases are
// followed. A command that cannot be read as certainly not a push (the git command or its
// subcommand comes from a variable, say) is refused too, with a reason that asks for the git
// command written plainly; that refusal is not noted as a push. Local turns are never touched. Neither is a turn that runs
// while a watcher take waits for its own turn to start, as long as this session's transcript does
// not show the instruction yet (DQ-20); with no readable transcript the push is refused. When a
// prompt in another session took the state file over, this session's turn record was set aside
// and is used here the same way (DQ-21). The record is looked up and marked under the state lock,
// so a prompt in another session cannot move it in between. Exit 0 always; silent unless it refuses. Plain Node ESM,
// no dependencies.
// DQ-33: the turn record is read first; a local turn is never parsed. Only on an instruction turn is the
// reader loaded (dynamic import): when it cannot be loaded, every command is refused. Git aliases are
// read with one `git config` call, on the first lookup. The state lock is not held while the line is read.
// DQ-37: a guard that does not hold the state lock after its wait refuses all the same and writes nothing
// to the state or a set-aside record (that write could bring back a turn another hook had just ended).
// A reader that throws, or answers anything but null or 'push', is an unclear answer.

import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { hookRoot, instructionTurn, onHookInput, readState, sessionPaths, withStateLock, writeDisplaced, writeState } from './session-inbox-lib.mjs';

const PUSH_REASON = 'Push refused: this turn runs a Session Instruction from the room, and a session instruction never pushes. ' +
  'Do not push. Say in your reply that push needs `push` and CONFIRMED in the room.';
const UNCLEAR_REASON = 'Command refused: this turn runs a Session Instruction from the room, a session instruction never pushes, and ' +
  'this command cannot be read as certainly not a git push (the git command or its subcommand is not written out). ' +
  'Write the git command plainly, with its subcommand as a literal word, and run it again. Do not push.';
const READER_MISSING = 'Command refused: this turn runs a Session Instruction from the room and the push reader ' +
  '(_wxAI/remote/session-push-match.mjs) could not be loaded, so no command can be shown not to push. Re-run ' +
  '`node _wxAI/remote/install.mjs`. Do not push.';

/**
 * DQ-42: where the command will run: the hook input's working directory when it names a directory,
 * else the project root. The aliases are read there, once.
 */
function aliasDir(i, root) {
  const cwd = i?.cwd;
  if (typeof cwd !== 'string' || !cwd) return root;
  try {
    return statSync(cwd).isDirectory() ? cwd : root;
  } catch {
    return root;
  }
}

/**
 * The configured git aliases (any config level) where the command runs, read once on the first lookup.
 * Git answers exit status 1 with nothing printed when no alias is set: none known. Any other
 * failure of the read (git not found, a config file git cannot parse, the time limit, output too
 * large) leaves the aliases unknown: every lookup then throws, which the reader answers as unclear (DQ-41).
 * DQ-42: git is never run again after a failed read; "nothing printed" is an empty output, not white space.
 */
function aliasLookup(dir) {
  let all = null;
  let unknown = false;
  return (name) => {
    if (unknown) throw new Error('the git aliases could not be read');
    if (!all) {
      const found = new Map();
      try {
        const out = execFileSync('git', ['config', '-z', '--get-regexp', '^alias\\.'], { cwd: dir, encoding: 'utf8', timeout: 1500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
        for (const entry of out.split('\0')) {
          const nl = entry.indexOf('\n');
          const key = nl < 0 ? entry : entry.slice(0, nl);
          if (key.toLowerCase().startsWith('alias.')) found.set(key.slice(6).toLowerCase(), nl < 0 ? '' : entry.slice(nl + 1));
        }
      } catch (e) {
        const noneSet = e?.status === 1 && !e.signal && !e.code && String(e.stdout ?? '') === '';
        if (!noneSet) {
          unknown = true;
          throw new Error('the git aliases could not be read');
        }
      }
      all = found;
    }
    const value = all.get(String(name).toLowerCase());
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  };
}

function deny(reason) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
}

// [SCOPE 165 / T028] BEGIN — the push guard fails closed where it cannot tell (FR-010)
const UNKNOWN_REASON = 'Push refused: this session cannot tell whether the turn runs a Session Instruction (the Session Inbox ' +
  'state file .wxai/session-state.json exists but cannot be read), so this command is refused unless it can be ' +
  'read as not a git push. Do not push. Ask the owner to check the Session Inbox state file.';

function hasWxai(dir) {
  try {
    return statSync(join(dir, '.wxai')).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The Session Inbox root (DQ-23, DQ-32): CLAUDE_PROJECT_DIR when it holds .wxai/, else the nearest folder holding
 * .wxai/ at or above the hook's cwd (or process.cwd()). Null when none: there is no Session Inbox, so no turn is an
 * instruction turn.
 */
function resolveRoot(i) {
  const env = process.env.CLAUDE_PROJECT_DIR;
  if (env && hasWxai(env)) return env;
  let dir = resolve(typeof i?.cwd === 'string' && i.cwd ? i.cwd : process.cwd());
  for (;;) {
    if (hasWxai(dir)) return dir;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** The state file exists but is not a state record. An absent file is not unreadable (no session is taking a turn). */
function stateUnreadable(root) {
  try {
    statSync(sessionPaths(root).state);
  } catch (err) {
    return err?.code !== 'ENOENT';
  }
  return readState(root) === null;
}

/** With the turn unknown: true when the command is refused, i.e. it is a push or cannot be read as certainly not one. */
async function unknownTurnRefuses(command, i) {
  if (typeof command !== 'string') return true;
  let pushVerdict = null;
  try {
    pushVerdict = (await import('./session-push-match.mjs')).pushVerdict;
  } catch { /* the reader is missing or broken */ }
  if (typeof pushVerdict !== 'function') return true;
  try {
    return pushVerdict(command, { ps: i.tool_name === 'PowerShell', resolveAlias: aliasLookup(aliasDir(i, hookRoot(i))) }) !== null;
  } catch {
    return true;
  }
}
// [SCOPE 165 / T028] END

async function run(i) {
  if (i.hook_event_name && i.hook_event_name !== 'PreToolUse') return;
  if (process.env.WXAI_REMOTE === '1') return;
  // Any tool that takes a command line: Bash, Monitor, PowerShell (the installed matcher names them).
  const command = i.tool_input?.command;
  if (command === undefined || command === null || command === '') return;
  // T028 (FR-010, DQ-23/32/48): no .wxai/ anywhere means no Session Inbox, so no instruction turn: left alone.
  // A state file that exists but does not parse: a push, or a command that cannot be read as not one, is refused.
  const root = resolveRoot(i);
  if (root === null) return;
  if (stateUnreadable(root)) {
    if (await unknownTurnRefuses(command, i)) deny(UNKNOWN_REASON);
    return;
  }
  // The turn record first: a local turn is never parsed.
  if (!withStateLock(root, () => instructionTurn(root, i))) return;
  let verdict = 'unclear'; // a command that is not text cannot be read
  if (typeof command === 'string') {
    let pushVerdict = null;
    try {
      pushVerdict = (await import('./session-push-match.mjs')).pushVerdict;
    } catch { /* the reader is missing or broken */ }
    if (typeof pushVerdict !== 'function') {
      deny(READER_MISSING);
      return;
    }
    try {
      verdict = pushVerdict(command, { ps: i.tool_name === 'PowerShell', resolveAlias: aliasLookup(aliasDir(i, root)) });
    } catch {
      verdict = 'unclear';
    }
    if (verdict !== null && verdict !== 'push') verdict = 'unclear';
  }
  if (verdict === null) return;
  if (verdict === 'push') {
    // Noted for the reply, under the lock, on the record as it is now. Without the lock: nothing written.
    try {
      withStateLock(root, ({ held }) => {
        if (!held) return;
        const found = instructionTurn(root, i);
        if (!found) return;
        if (found.own) writeState(root, { ...found.turn, pushRefused: true }, { keepAt: true });
        else writeDisplaced(root, { ...found.turn, pushRefused: true });
      });
    } catch { /* the refusal stands */ }
  }
  deny(verdict === 'push' ? PUSH_REASON : UNCLEAR_REASON);
}

onHookInput((i) => {
  run(i).catch(() => { /* a hook failure must never break a session */ });
});
// [SCOPE 165 / T015] END
