// Context Engine: the clean restart at a task boundary (SCOPE-093 FR-025; plan P1).
//
// At the end of a turn that finished a task, with nothing still running and the context over the set
// level, the state file is written and checked, and a restart request is put in the session's own
// folder in the profile. The request holds numbers and a label; it can say "restart now" and nothing
// else. Under the Project Agent the launcher takes it. Anywhere else nothing restarts by itself: the
// developer is asked to clear, and the session-start hook puts the state back.

import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { contextFill, rowsBackward } from './fill.mjs';
import { logRow } from './log.mjs';
import { sessionDir, writePrivate } from './paths.mjs';
import { readRestartSettings, readSwitches } from './settings.mjs';
import { readState, refreshState } from './state.mjs';

// [SCOPE 093 / T029] BEGIN — what counts as a finished task: a commit, an implement unit, a task marked done
const COMMAND_START = String.raw`(?:^|[\n;&|(])\s*(?:\w+=\S*\s+)*`;
const GIT_COMMIT = new RegExp(String.raw`${COMMAND_START}git(?:\s+-[cC]\s+(?:"[^"]*"|'[^']*'|\S+)|\s+--?[\w-]+(?:=\S+)?)*\s+commit(?=$|[\s;&|)])`);
const IMPLEMENT = /(?:wxkanban-agent|wxai\.mjs)["']?\s+implement\s+["']?[\w-]+\/\w+/;
const STATE_DONE = /engine[\\/]cli\.mjs["']?\s+state\s[^\n;&|]*--done\b/;
const NOT_REAL = /--(?:dry-run|print-prompt|help)\b/;
const NOTHING_DONE = /nothing (?:added )?to commit|no changes added to commit|^(?:fatal|error):/m;
const MARK_DONE = /^mcp__.+__project[_.]update_task(?:_status)?$/;
const SHELLS = ['Bash', 'PowerShell'];
// [SCOPE 093 / T029] END

// [SCOPE 093 / T029] BEGIN — does this row start a turn? Hook feedback, tool results and compaction summaries do not
function startsTurn(row) {
  if (row.type !== 'user' || row.isCompactSummary === true) return false;
  const content = row.message?.content;
  if (Array.isArray(content) && content.some((b) => b?.type === 'tool_result')) return false;
  return row.isMeta !== true || Boolean(row.origin);
}
// [SCOPE 093 / T029] END

// [SCOPE 093 / T029] BEGIN — a tool result as text, to tell a real commit from one that did nothing
function resultText(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n') : '';
}

function finishedTask(call, result) {
  if (result.is_error === true) return false;
  if (MARK_DONE.test(call.name)) return call.input?.status === 'done';
  const command = SHELLS.includes(call.name) && typeof call.input?.command === 'string' ? call.input.command : '';
  if (!command || NOT_REAL.test(command)) return false;
  if (IMPLEMENT.test(command) || STATE_DONE.test(command)) return true;
  return GIT_COMMIT.test(command) && !NOTHING_DONE.test(resultText(result.content));
}
// [SCOPE 093 / T029] END

// [SCOPE 093 / T029] BEGIN — task boundary: the turn that just ended finished a task, and nothing is still running
export function atTaskBoundary(rows, input = {}) {
  const running = [input.background_tasks, input.session_crons].some((v) => Array.isArray(v) && v.length > 0);
  if (running) return false;
  const results = new Map();
  let finished = false;
  // Newest first, so a call's result is seen before the call.
  for (const row of rows) {
    if (startsTurn(row)) break;
    const content = Array.isArray(row.message?.content) ? row.message.content : [];
    for (const block of content) {
      if (block?.type === 'tool_result') results.set(block.tool_use_id, block);
      if (block?.type !== 'tool_use') continue;
      const result = results.get(block.id);
      if (!result) return false;
      finished ||= finishedTask(block, result);
    }
  }
  return finished;
}
// [SCOPE 093 / T029] END

// [SCOPE 093 / T029] BEGIN — the request file: write, look, take, remove
function requestFile(root, sessionId, env) {
  return join(sessionDir(root, sessionId, env), 'restart.json');
}

export function clearRequest(root, sessionId, env = process.env) {
  if (sessionId) rmSync(requestFile(root, sessionId, env), { force: true });
}

/** This session's request, or null. The mode is the setting as it stands now, not what the file says. */
export function readRequest(root, sessionId, env = process.env) {
  if (!sessionId || readSwitches(root, { sessionId, env }).engine !== 'on') return null;
  try {
    const { at, fill } = JSON.parse(readFileSync(requestFile(root, sessionId, env), 'utf8'));
    return Number.isFinite(at) && Number.isFinite(fill) ? { at, fill, mode: readRestartSettings(root).restart } : null;
  } catch {
    return null;
  }
}

/** For the launcher, right before it restarts: the request is used once, and the restart is logged. */
export function takeRequest(root, sessionId, env = process.env) {
  const request = readRequest(root, sessionId, env);
  if (!request) return null;
  clearRequest(root, sessionId, env);
  logRow(root, 'restart', { step: 'carried-out', fill: request.fill }, { sessionId, env });
  return request;
}
// [SCOPE 093 / T029] END

// [SCOPE 093 / T029] BEGIN — end of a turn: request a restart, or say why the developer should act; null is silence
export function endOfTurn({ input, root, sessionId, env = process.env, now = Date.now() }) {
  if (!sessionId) return null;
  // Every end of turn decides afresh: a request from an earlier turn never outlives this line.
  clearRequest(root, sessionId, env);
  if (typeof input.transcript_path !== 'string') return null;
  const settings = readRestartSettings(root);
  const filled = contextFill(rowsBackward(input.transcript_path), settings.contextWindow);
  if (!filled || filled.percent < settings.restartLevel) return null;
  if (!atTaskBoundary(rowsBackward(input.transcript_path), input)) return null;

  refreshState(root, env);
  const fill = Math.round(filled.percent);
  const launcher = env.WXAI_REMOTE === '1';
  // Checked on the file as written, not on what was meant to be written.
  if (!readState(root, env).nextStep) {
    logRow(root, 'restart', { step: 'no-next-step', fill }, { sessionId, env });
    return launcher ? null : { systemMessage: `Context engine: context is ${fill}% full and a task is done, but the state file has no next step, so clearing now would lose your place. Ask Claude to record the next step first.` };
  }
  writePrivate(requestFile(root, sessionId, env), `${JSON.stringify({ at: now, fill, mode: settings.restart })}\n`, env);
  logRow(root, 'restart', { step: 'requested', fill }, { sessionId, env });
  return launcher ? null : { systemMessage: `Context engine: a task is done and context is ${fill}% full. The state is saved: type /clear to go on with a clean context, and it is put back.` };
}
// [SCOPE 093 / T029] END
