#!/usr/bin/env node
// [SCOPE 165 / T011] BEGIN — Session Inbox Stop hook: reply, busy delivery, idle state, arm the watcher (FR-006, FR-005, FR-003, FR-007, FR-008)
// [SCOPE 165 / T011] MODIFIED-BY — DQ-14: an instruction turn's continuation takes or arms
// [SCOPE 165 / T028] MODIFIED-BY — a take whose state cannot be written is undone (takeWithState); the reply falls back to the instruction's own turn only, the fixed no-message line when none; a watcher take given up after 10 minutes posts a fixed room note; the arm command quotes the session id and root
// [SCOPE 165 / T024] MODIFIED-BY — S-3: a turn the transcript shows started after the instruction is local, noted or not
// [SCOPE 165 / T021] MODIFIED-BY — DQ-20/DQ-21/DQ-25: prompts noted on a running instruction turn are settled from the transcript at its end; an unstarted watcher take is left alone (given up after 10 minutes); a set-aside turn record still replies; claim and state are read under the state lock
// [SCOPE 165 / T031] MODIFIED-BY — DQ-33: counts the Stop-hook blocks in the run and never takes on a block Claude Code may ignore; the "Not run" backstop
// [SCOPE 165 / T032] MODIFIED-BY — DQ-33: waits up to 2.5 s for the state lock; without it, takes nothing and writes no idle
//
// Registered for Stop beside session-feed-hook.mjs (which is unchanged). At the end of a turn:
//   1. If the turn ran a Session Instruction, its last message goes to the Session Outbox; the
//      Project Agent masks it, caps it and posts it to the room (FR-008). Local turns post nothing.
//   2. If this session holds the Inbox Claim, it takes the oldest waiting instruction and continues
//      with it: {"decision":"block"} with the instruction as the reason (FR-006). One per turn.
//   3. Otherwise the session reads idle.
//   4. With the Project Agent running and no idle watcher for this session, it blocks once to arm
//      it (FR-007). WXKANBAN_SESSION_WATCH=0 turns the watcher off (busy delivery only).
// A hook continuation (stop_hook_active) runs 2 and 4 only when it ends a turn an instruction
// started (DQ-14): that turn is the instruction's own, and the watcher exited when it took an
// earlier one. A continuation of a local or watcher-arm turn takes nothing and arms nothing, so
// every block consumes one instruction file or arms once, and the chain ends. If the watcher took
// an instruction during a continuation (the arm turn), or during a local turn whose prompt raced the
// take (DQ-20), that turn's end does nothing at all: the instruction's own turn starts when the
// session wakes, and its reply comes from that turn's end. A take that has not started after 10
// minutes is given up: nothing is posted and the session reads idle again (FR-007).
// When a prompt in another session took the state file over mid-turn, this session's turn record
// was set aside; its reply is posted from that record, which is then removed (DQ-21).
// Steps 2 and 3 run under the state lock and re-read the state there: a watcher take that lands while
// this hook runs is left alone, never overwritten with idle. The hook waits up to 2.5 s for the lock;
// without it, it takes nothing, writes no idle and arms nothing (DQ-33).
// Claude Code ends a turn by itself after a run of Stop-hook blocks with no tool call between them
// (9 by default, CLAUDE_CODE_STOP_HOOK_BLOCK_CAP) and ignores the last one. The hook counts the run's
// blocks (from the transcript; else from the count kept on its own take; else it does not know) and
// takes only while the block it would make is at least three short of the cap: from two short it
// leaves the Inbox alone and writes idle, and when no watcher is alive it asks for one instead, a
// tool call that ends the run. Not knowing the count on a continuation, it takes nothing. An
// instruction handed over on a block Claude Code ignored never ran: it gets the reply "Not run: …
// Send it again." and the state goes idle (DQ-33).
// The Project Agent's own session (WXAI_REMOTE=1) is skipped. Exit 0 always; never touches .env.

import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clearDisplaced,
  deliveredRecord,
  endedBeforeStart,
  HOOK_LOCK_WAIT_MS,
  hookRoot,
  GIVE_UP_REPLY,
  NO_MESSAGE_REPLY,
  replyAfterInstruction,
  NOT_RUN_REPLY,
  onHookInput,
  pendingFate,
  projectAgentLive,
  readClaim,
  readDisplaced,
  readState,
  renderInstruction,
  stopBlocksInRun,
  takeWithState,
  transcriptHas,
  turnStartedAfter,
  unstartedTake,
  watcherAlive,
  writeOutbox,
  withStateLock,
  writeReply,
  writeState,
} from './session-inbox-lib.mjs';

/** Claude Code's run-of-blocks cap: CLAUDE_CODE_STOP_HOOK_BLOCK_CAP when a positive integer, else 9. */
function blockCap() {
  const raw = process.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP;
  const n = typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : 9;
}

// With no readable transcript, the run is counted on the hook's own takes, and takes stop after this many.
const BLOCKS_KEPT_MAX = 5;

// [SCOPE 165 / T028] BEGIN — one POSIX shell word for the arm-watcher command (FR-007)
/** Single quotes around the value; each ' inside is written '\'' so nothing in it is expanded or split. */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}
// [SCOPE 165 / T028] END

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
  const shared = readState(root);
  const own = !!shared && shared.sessionId === sessionId;
  // This session's turn record: the state when it is this session's, else the set-aside copy (DQ-21).
  const displaced = own ? null : readDisplaced(root, sessionId);
  const state = own ? shared : displaced;

  const handed = !!(state && state.sessionId === sessionId && state.state === 'working' && state.origin !== 'local' && state.instruction);
  // DQ-33 backstop: the instruction was handed over on a block Claude Code ignored, so it never ran.
  // Its "Not run" reply is posted under the lock below; this turn is not its.
  const lost = handed && state.via === 'hook' && endedBeforeStart(i.transcript_path, `[Session Instruction ${state.origin}`) === true;
  const running = handed && !lost;
  // DQ-14: the watcher took an instruction while this continuation (the arm turn) ran, and the session has
  // not seen it yet: it is not this turn's. No reply, no take, no idle, no arm; the session wakes into it.
  // If the wake already reached this turn (the instruction is in the transcript), this turn is its own.
  // DQ-20: the same holds for a local turn's first end: a prompt that raced the take left the state alone.
  const unseen = running && state.via === 'watcher' && !transcriptHas(i.transcript_path, `[Session Instruction ${state.origin}`);
  if (unseen && unstartedTake(state)) return;
  // Past 10 minutes an unseen take is lost (FR-007): this turn was not its, and the session goes idle below.
  // DQ-14: did a Session Instruction start the turn that is ending now?
  // DQ-25: prompts that reached the running instruction turn were noted on its record. It is still the
  // instruction's turn only when the transcript shows every one was taken into it. One that started a
  // new turn, or is not shown either way, makes this turn local: nothing posts.
  const fate = running && !unseen ? pendingFate(state, i.transcript_path).verdict : 'none';
  // The notes are the claim hook's, and a note that was never written is not there to read. So this
  // hook also reads the transcript itself: a prompt or notice that started a turn after the
  // instruction reached the session makes this turn local, noted or not. Nothing posts.
  const overtaken = running && !unseen && fate !== 'turn' && fate !== 'unknown' &&
    turnStartedAfter(i.transcript_path, `[Session Instruction ${state.origin}`) === true;
  const superseded = fate === 'turn' || fate === 'unknown' || overtaken;
  const instructionTurn = running && !unseen && !superseded;
  // A hook may block (take or arm) at a turn's first end, or when the continuation ends an instruction
  // turn, or a turn that was one until a noted prompt made it local (DQ-25: the Inbox must not strand).
  const mayBlock = !continuing || instructionTurn || superseded;
  // DQ-33: the block this hook would make is number `next` in the run. A turn's first end starts a
  // run; a continuation's run is counted from the transcript, else from the count kept on this
  // hook's own take, else it is not known. A take needs `next` three short of the cap (with only the
  // kept count, also at most 5); the watcher request, a tool call, needs any block but the ignored one.
  const cap = blockCap();
  let prior = continuing ? stopBlocksInRun(i.transcript_path) : 0;
  let kept = false;
  if (prior === null && own && state.via === 'hook' && Number.isSafeInteger(state.blocks) && state.blocks > 0) {
    prior = state.blocks;
    kept = true;
  }
  const next = prior === null ? null : prior + 1;
  const mayTake = next !== null && next <= cap - 3 && (!kept || next <= BLOCKS_KEPT_MAX);
  const mayArm = next === null || next < cap;

  // 1. The reply of an instruction-started turn (FR-008).
  if (instructionTurn) {
    // T028: without last_assistant_message, only the text after this instruction's own line counts
    const raw = typeof i.last_assistant_message === 'string' && i.last_assistant_message.trim()
      ? i.last_assistant_message
      : replyAfterInstruction(i.transcript_path, `[Session Instruction ${state.origin}`);
    writeReply(root, state, raw.trim() ? raw : NO_MESSAGE_REPLY);
  }

  // 2 and 3 under the state lock (DQ-14). A watcher take that landed after the read above (the arm
  // turn's watcher) belongs to its own turn: no take, no idle, no arm.
  // DQ-21: the claim and the state are read here, under the lock, and nothing below goes by the read
  // above: a prompt in another session may have taken both over while this hook waited.
  // DQ-33: the hooks wait up to 2.5 s; without the lock this hook takes nothing, writes no idle and
  // arms nothing: another process may have just written the state.
  const outcome = withStateLock(root, ({ held }) => {
    const mine = readClaim(root) === sessionId;
    const now = readState(root);
    // The lost instruction's record as it is now: the backstop replies only if it is still the same.
    const record = lost && held ? (own ? now : readDisplaced(root, sessionId)) : null;
    // T028 (FR-007, DQ-21): this session's record as it is now: the state, or its set-aside copy after another session took over.
    const turnRecord = held ? (own ? now : readDisplaced(root, sessionId)) : null;
    clearDisplaced(root, sessionId); // this turn is over: replied, or given up
    if (!held) return { mine: false };
    if (
      record && record.sessionId === sessionId && record.state === 'working' && record.via === 'hook' &&
      record.origin === state.origin && record.instruction
    ) writeReply(root, record, NOT_RUN_REPLY);
    if (
      now && now.sessionId === sessionId && now.state === 'working' && now.origin !== 'local' &&
      now.via === 'watcher' && now.origin !== shared?.origin
    ) return { watcherTook: true };

    // T028 (FR-007): a watcher take given up after 10 minutes gets one fixed room note, naming the sender
    // and the head only. The state goes idle below, so the note is written once.
    if (
      unseen && !unstartedTake(state) && turnRecord && turnRecord.sessionId === sessionId && turnRecord.state === 'working' &&
      turnRecord.via === 'watcher' && turnRecord.origin === state.origin && turnRecord.instruction
    ) {
      try {
        writeOutbox(root, {
          kind: 'reply',
          instructionId: turnRecord.origin,
          senderUserId: turnRecord.instruction.senderUserId,
          senderName: turnRecord.instruction.senderName,
          head: turnRecord.instruction.head,
          text: GIVE_UP_REPLY,
          at: new Date().toISOString(),
        });
      } catch { /* the note is lost, never the session */ }
    }

    // 2. Busy delivery: one instruction per turn; on a continuation only after an instruction turn (FR-006, DQ-14);
    // never on a block Claude Code may ignore (DQ-33): the instruction stays in the Inbox.
    if (mine && mayBlock && mayTake) {
      // T028: a take whose state cannot be written is undone inside takeWithState (the Inbox keeps it)
      let instruction = null;
      try {
        instruction = takeWithState(root, sessionId, 'hook', { blocks: next });
      } catch {
        return { takeFailed: true };
      }
      if (instruction) return { instruction, mine };
    }

    // 3. Idle (FR-003). Only the claimed session owns the one state file.
    if (mine || now?.sessionId === sessionId) writeState(root, { state: 'idle', origin: 'local', sessionId });
    return { mine };
  }, { waitMs: HOOK_LOCK_WAIT_MS });
  if (outcome.watcherTook) return;
  // T028: the take was undone (the state could not be written): nothing is blocked, nothing armed
  if (outcome.takeFailed) return;
  if (outcome.instruction) {
    try { writeOutbox(root, deliveredRecord(outcome.instruction, sessionId)); } catch { /* audit row lost, delivery stands */ }
    block(renderInstruction(outcome.instruction));
    return;
  }

  // 4. Arm the idle watcher once per turn (FR-007).
  if (
    outcome.mine && mayBlock && mayArm && process.env.WXKANBAN_SESSION_WATCH !== '0' &&
    projectAgentLive(root) && !watcherAlive(root, sessionId)
  ) {
    // T028 (FR-007): a backslash is a path separator on Windows only; on POSIX a folder name may hold one.
    const posixPath = (p) => (process.platform === 'win32' ? p.replace(/\\/g, '/') : p);
    const watcher = posixPath(join(dirname(fileURLToPath(import.meta.url)), 'session-inbox-watch.mjs'));
    block(
      'Arm the Session Inbox watcher so room instructions reach this session while it is idle: run ' +
        `node ${shellQuote(watcher)} --session ${shellQuote(sessionId)} --root ${shellQuote(posixPath(root))} ` +
        'as ONE background Bash command (run_in_background), then end your turn with no other work. ' +
        'When it exits, treat its output like a local prompt.',
    );
  }
});
// [SCOPE 165 / T011] END
