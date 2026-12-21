#!/usr/bin/env node
// [SCOPE 165 / T010] BEGIN — UserPromptSubmit hook: the Inbox Claim and state working (FR-005, FR-003)
// [SCOPE 165 / T010] MODIFIED-BY — DQ-14: state lock; a started turn drops via
// [SCOPE 165 / T024] MODIFIED-BY — S-1: a notice that holds the marker starts the turn only for an unstarted watcher take; on a running turn it is noted
// [SCOPE 165 / T021] MODIFIED-BY — DQ-20/DQ-18/DQ-21/DQ-25: wake notice, message typed mid-turn (noted here, settled later), another session's running turn
// [SCOPE 165 / T031] MODIFIED-BY — DQ-33: an instruction handed over on a block Claude Code ignored gets the "Not run" reply, and the state goes idle
// [SCOPE 165 / T032] MODIFIED-BY — DQ-33: waits up to 2.5 s for the lock and never writes over a newer record without it; a typed prompt that quotes the marker is the person's
//
// A person typed in this session: it becomes the one session that takes Session Instructions
// (the claim holds its session id), and the session state reads working with origin "local".
// The watcher's wake, a background-task notice that carries the instruction (inline, or in the
// watcher output it names), starts the instruction's turn and keeps its origin, so its reply goes to
// the room (DQ-20). A prompt a person types is theirs even when it quotes the full marker (DQ-33).
// While a watcher take has not started its turn yet, a local prompt leaves the state alone: the
// take's own wake follows (DQ-20; treated as lost after 10 minutes). A message typed into a running
// instruction turn keeps the turn the instruction's, so its reply still posts (DQ-18). Claude Code
// records where a prompt went (into the running turn, or the start of a new one) only after this
// hook returns, so this hook does not decide: it leaves the instruction turn's record in place and
// notes the prompt on it; the Stop hook and the push guard settle it from the transcript (DQ-25).
// A background-task notice is not a person typing: in a session that does not hold the claim it
// claims nothing and never makes a turn local, so two sessions' watchers cannot trade the claim
// (FR-005), and at any age it leaves an unstarted take alone.
// There is one state file. When this prompt takes it over while another session still runs an
// instruction turn, that turn's record is set aside first, so that session still refuses a push
// and still posts its reply (DQ-21). This session's own set-aside record is judged like the state.
// An instruction the Stop hook handed over on a block that Claude Code ignored (its block cap) never
// ran: it gets the reply "Not run: … Send it again." and the state goes idle (DQ-33).
// The hook waits up to 2.5 s for the state lock. Without it, it writes no state over a record that
// changed since it read it, nor over a watcher take: the state is re-read right before writing (DQ-33).
//
// The Project Agent's own session (WXAI_REMOTE=1) never claims. Silent, exit 0, well under 200 ms,
// never touches .env. Plain Node ESM, no dependencies.

import {
  clearDisplaced,
  displaceState,
  endedBeforeStart,
  HOOK_LOCK_WAIT_MS,
  hookRoot,
  isNotice,
  noticeCarries,
  NOT_RUN_REPLY,
  notePrompt,
  onHookInput,
  pendingFate,
  readClaim,
  readDisplaced,
  readState,
  unstartedTake,
  withStateLock,
  writeClaim,
  writeDisplaced,
  writeReply,
  writeState,
} from './session-inbox-lib.mjs';

/**
 * What this prompt is to the instruction turn on record: its start, not its (keep), a new local
 * turn, or not known yet (DQ-25: taken into the running turn, or the start of a new one).
 */
function judge(turn, prompt, notice, transcriptPath) {
  if (!turn || turn.origin === 'local') return 'local';
  const marker = `[Session Instruction ${turn.origin}`;
  // A background-task notice starts the instruction's turn only as the wake of a watcher take that
  // has not started yet. On a turn already running, the instruction itself can make a task whose
  // notice holds the marker, so there a notice is judged like any other prompt (noted, settled later).
  // DQ-33: a typed prompt never starts it, even one that quotes the full marker: it is the person's.
  const carries = notice && turn.via === 'watcher' && (prompt.includes(marker) || noticeCarries(prompt, marker));
  if (carries) {
    // A prompt noted on the record already started a new turn: the instruction turn is over, and
    // nothing brings it back (its notes would be dropped, and a local reply would post).
    return pendingFate(turn, transcriptPath).verdict === 'turn' ? 'local' : 'start';
  }
  if (turn.state !== 'working') return 'local';
  // DQ-20: a watcher take whose turn has not started: this turn is not its, and its wake follows.
  // Past 10 minutes the take is lost, and a person's prompt is local.
  if (turn.via === 'watcher') return notice || unstartedTake(turn) ? 'keep' : 'local';
  // DQ-18, DQ-25: the instruction turn is running. Where this prompt goes is not on record yet.
  return 'undecided';
}

onHookInput((i) => {
  if (i.hook_event_name && i.hook_event_name !== 'UserPromptSubmit') return;
  if (process.env.WXAI_REMOTE === '1') return;
  const sessionId = typeof i.session_id === 'string' ? i.session_id : '';
  if (!sessionId) return;
  const root = hookRoot(i);
  const prompt = typeof i.prompt === 'string' ? i.prompt : '';
  const notice = isNotice(prompt);
  // DQ-14: claim and state under the state lock, so a watcher take cannot land between them.
  withStateLock(root, ({ held }) => {
    let state = readState(root);
    let own = !!state && state.sessionId === sessionId;
    // This session's turn record: the state when it is this session's, else the set-aside copy (DQ-21).
    let turn = own ? state : readDisplaced(root, sessionId);
    // DQ-33 backstop: the Stop hook handed this instruction over on a block Claude Code ignored, so it
    // never ran. The room hears so, and the turn record is closed. Only under the lock: another hook
    // may be posting the same reply.
    if (
      held && turn && turn.sessionId === sessionId && turn.state === 'working' && turn.via === 'hook' &&
      turn.origin !== 'local' && turn.instruction &&
      endedBeforeStart(i.transcript_path, `[Session Instruction ${turn.origin}`) === true
    ) {
      writeReply(root, turn, NOT_RUN_REPLY);
      if (own) writeState(root, { state: 'idle', origin: 'local', sessionId });
      else clearDisplaced(root, sessionId);
      state = readState(root);
      own = !!state && state.sessionId === sessionId;
      turn = own ? state : null;
    }
    // DQ-33: without the lock, a state write goes ahead only when the record is still the one read
    // above and is not a watcher take: another process may have just written it.
    const seen = JSON.stringify(state);
    const put = (rec, opts) => {
      if (!held) {
        const now = readState(root);
        if (JSON.stringify(now) !== seen || (now?.state === 'working' && now.via === 'watcher')) return;
      }
      writeState(root, rec, opts);
    };
    let verdict = judge(turn, prompt, notice, i.transcript_path);
    // DQ-25: note the prompt on the turn record (a prompt that cannot be noted leaves a mark that
    // keeps the turn undecided). Only when an earlier noted prompt already started a new turn is
    // the instruction turn over, and this prompt local.
    let noted = null;
    if (verdict === 'undecided') {
      const fate = pendingFate(turn, i.transcript_path);
      if (fate.verdict !== 'turn') noted = notePrompt({ ...turn, pending: fate.open }, i.transcript_path, prompt);
      if (!noted) verdict = 'local';
    }
    // The instruction's own turn has started: it is no longer an unstarted watcher take (DQ-14, DQ-20),
    // and prompts noted before it began are not its (DQ-25).
    const started = () => {
      const { via: _via, at: _at, pending: _pending, ...rest } = turn;
      return { ...rest, state: 'working' };
    };

    if (notice && readClaim(root) !== sessionId) {
      // Not a person typing, and not the listening session: no claim, and the state file is not ours to write.
      if (verdict === 'start') {
        if (own) put(started());
        else writeDisplaced(root, { ...started(), at: new Date().toISOString() });
      } else if (verdict === 'undecided') {
        if (own) put(noted, { keepAt: true });
        else writeDisplaced(root, noted);
      } else if (verdict === 'local' && !own) clearDisplaced(root, sessionId); // a new turn: the set-aside instruction turn is over
      return;
    }

    writeClaim(root, sessionId);
    // DQ-21: another session's running instruction turn keeps its record.
    if (state && !own && state.state === 'working' && state.origin !== 'local' && state.instruction) displaceState(root, state);
    if (verdict === 'start') put(started());
    else if (verdict === 'keep') {
      if (own) return; // left alone
      put(turn, { keepAt: true }); // back from the set-aside copy, as it was
    } else if (verdict === 'undecided') put(noted, { keepAt: true }); // the record stays, with the note
    else put({ state: 'working', origin: 'local', sessionId });
    clearDisplaced(root, sessionId);
  }, { waitMs: HOOK_LOCK_WAIT_MS });
});
// [SCOPE 165 / T010] END
