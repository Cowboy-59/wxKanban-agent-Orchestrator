#!/usr/bin/env node
// [SCOPE 165 / T010] BEGIN — UserPromptSubmit hook: the Inbox Claim and state working (FR-005, FR-003)
//
// A person typed in this session: it becomes the one session that takes Session Instructions
// (the claim holds its session id), and the session state reads working with origin "local".
// A prompt that carries the instruction this session is already running keeps the instruction's
// origin, so its reply still goes to the room.
//
// The Project Agent's own session (WXAI_REMOTE=1) never claims. Silent, exit 0, well under 200 ms,
// never touches .env. Plain Node ESM, no dependencies.

import { hookRoot, onHookInput, readState, writeClaim, writeState } from './session-inbox-lib.mjs';

onHookInput((i) => {
  if (i.hook_event_name && i.hook_event_name !== 'UserPromptSubmit') return;
  if (process.env.WXAI_REMOTE === '1') return;
  const sessionId = typeof i.session_id === 'string' ? i.session_id : '';
  if (!sessionId) return;
  const root = hookRoot(i);
  writeClaim(root, sessionId);
  const state = readState(root);
  const prompt = typeof i.prompt === 'string' ? i.prompt : '';
  if (state && state.sessionId === sessionId && state.origin !== 'local' && prompt.includes(`[Session Instruction ${state.origin}`)) {
    writeState(root, { ...state, state: 'working' });
    return;
  }
  writeState(root, { state: 'working', origin: 'local', sessionId });
});
// [SCOPE 165 / T010] END
