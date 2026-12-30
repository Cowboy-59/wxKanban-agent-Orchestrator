#!/usr/bin/env node
// Context Engine, Stop hook. SCOPE-093 FR-015, FR-025, FR-028, FR-029.
// At a task boundary with the context over the set level: state file, then a restart request. Then
// the session's status and the counts.

import { countHelpers, countTurn } from '../counters.mjs';
import { runHook } from '../hook-io.mjs';
import { clearRequest, endOfTurn } from '../restart.mjs';
import { keepStatus } from '../status.mjs';

// [SCOPE 093 / T012] BEGIN — end-of-turn entry
// MODIFIED-BY [SCOPE 093 / T029] — restart request; with the engine off, one left from before is removed
// MODIFIED-BY [SCOPE 093 / T031] — the session's status, also when the restart part fails
// MODIFIED-BY [SCOPE 093 / T032] — the turn counted, engine on or off; helper start sizes
await runHook('Stop', {
  whenOn({ input, root, sessionId }) {
    try {
      return endOfTurn({ input, root, sessionId });
    } finally {
      keepStatus(root, sessionId, { transcript: input.transcript_path });
      countTurn(root, sessionId, 'on');
      countHelpers(root, sessionId, input.transcript_path);
    }
  },
  whenOff({ root, sessionId }) {
    countTurn(root, sessionId, 'off');
    clearRequest(root, sessionId);
  },
});
// [SCOPE 093 / T012] END
