#!/usr/bin/env node
// [SCOPE 165 / T015] BEGIN — PreToolUse (Bash) push guard for Session Instruction turns (FR-010)
//
// While this session's turn runs a Session Instruction from the room, a Bash command that runs
// `git push` is refused, and the state notes it so the reply posted to the room says push needs
// `push` and CONFIRMED in the room. Local turns are never touched. Exit 0 always; silent unless it
// refuses. Plain Node ESM, no dependencies.

import { hookRoot, onHookInput, readState, writeState } from './session-inbox-lib.mjs';

export const PUSH = /\bgit\b[^|;&\n]*\bpush\b/i;

onHookInput((i) => {
  if (i.hook_event_name && i.hook_event_name !== 'PreToolUse') return;
  if (i.tool_name && i.tool_name !== 'Bash') return;
  if (process.env.WXAI_REMOTE === '1') return;
  const command = typeof i.tool_input?.command === 'string' ? i.tool_input.command : '';
  if (!PUSH.test(command)) return;
  const root = hookRoot(i);
  const state = readState(root);
  if (!state || state.sessionId !== i.session_id || state.state !== 'working' || state.origin === 'local') return;
  try { writeState(root, { ...state, pushRefused: true }); } catch { /* the refusal stands */ }
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason:
        'Push refused: this turn runs a Session Instruction from the room, and a session instruction never pushes. ' +
        'Do not push. Say in your reply that push needs `push` and CONFIRMED in the room.',
    },
  }));
});
// [SCOPE 165 / T015] END
