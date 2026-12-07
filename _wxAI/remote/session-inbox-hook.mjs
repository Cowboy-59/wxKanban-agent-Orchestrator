#!/usr/bin/env node
// [SCOPE 165 / T011] BEGIN — Session Inbox Stop hook: reply, busy delivery, idle state, arm the watcher (FR-006, FR-005, FR-003, FR-007, FR-008)
//
// Registered for Stop beside session-feed-hook.mjs (which is unchanged). At the end of a turn:
//   1. If the turn ran a Session Instruction, its last message goes to the Session Outbox; the
//      Project Agent masks it, caps it and posts it to the room (FR-008). Local turns post nothing.
//   2. If this session holds the Inbox Claim and the turn is not already a hook continuation
//      (stop_hook_active), it takes the oldest waiting instruction and continues with it:
//      {"decision":"block"} with the instruction as the reason (FR-006). One per turn.
//   3. Otherwise the session reads idle.
//   4. With the Project Agent running and no idle watcher for this session, it blocks once to arm
//      it (FR-007). WXKANBAN_SESSION_WATCH=0 turns the watcher off (busy delivery only).
// The Project Agent's own session (WXAI_REMOTE=1) is skipped. Exit 0 always; never touches .env.

import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  deliveredRecord,
  hookRoot,
  instructionState,
  lastAssistantText,
  mask,
  onHookInput,
  projectAgentLive,
  readClaim,
  readState,
  renderInstruction,
  takeOldest,
  watcherAlive,
  writeOutbox,
  writeState,
} from './session-inbox-lib.mjs';

const REPLY_HOOK_MAX = 20000;

function block(reason) {
  process.stdout.write(JSON.stringify({ decision: 'block', reason }));
}

onHookInput((i) => {
  if (i.hook_event_name && i.hook_event_name !== 'Stop') return;
  if (process.env.WXAI_REMOTE === '1') return;
  const sessionId = typeof i.session_id === 'string' ? i.session_id : '';
  if (!sessionId) return;
  const root = hookRoot(i);
  const continuing = i.stop_hook_active === true;
  const state = readState(root);

  // 1. The reply of an instruction-started turn (FR-008).
  if (state && state.sessionId === sessionId && state.state === 'working' && state.origin !== 'local' && state.instruction) {
    const raw = typeof i.last_assistant_message === 'string' && i.last_assistant_message.trim()
      ? i.last_assistant_message
      : lastAssistantText(i.transcript_path);
    try {
      writeOutbox(root, {
        kind: 'reply',
        instructionId: state.origin,
        senderUserId: state.instruction.senderUserId,
        senderName: state.instruction.senderName,
        head: state.instruction.head,
        text: mask(root, raw).slice(0, REPLY_HOOK_MAX),
        ...(state.pushRefused === true ? { pushRefused: true } : {}),
        at: new Date().toISOString(),
      });
    } catch { /* the reply is lost, never the session */ }
  }

  const claim = readClaim(root);
  const mine = claim === sessionId;

  // 2. Busy delivery: one instruction per turn, never on a hook continuation (FR-006).
  if (mine && !continuing) {
    const instruction = takeOldest(root);
    if (instruction) {
      writeState(root, instructionState(instruction, sessionId));
      try { writeOutbox(root, deliveredRecord(instruction, sessionId)); } catch { /* audit row lost, delivery stands */ }
      block(renderInstruction(instruction));
      return;
    }
  }

  // 3. Idle (FR-003). Only the claimed session owns the one state file.
  if (mine || state?.sessionId === sessionId) writeState(root, { state: 'idle', origin: 'local', sessionId });

  // 4. Arm the idle watcher once per turn (FR-007).
  if (
    mine && !continuing && process.env.WXKANBAN_SESSION_WATCH !== '0' &&
    projectAgentLive(root) && !watcherAlive(root, sessionId)
  ) {
    const watcher = join(dirname(fileURLToPath(import.meta.url)), 'session-inbox-watch.mjs').replace(/\\/g, '/');
    block(
      'Arm the Session Inbox watcher so room instructions reach this session while it is idle: run ' +
        `node "${watcher}" --session ${sessionId} --root "${root.replace(/\\/g, '/')}" ` +
        'as ONE background Bash command (run_in_background), then end your turn with no other work. ' +
        'When it exits, treat its output like a local prompt.',
    );
  }
});
// [SCOPE 165 / T011] END
