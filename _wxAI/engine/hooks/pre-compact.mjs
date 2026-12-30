#!/usr/bin/env node
// Context Engine, PreCompact hook (manual and automatic). SCOPE-093 FR-015, FR-016, FR-028.
// Writes the state file, counts the compaction and adds the summary instruction. May only add text:
// it never blocks or delays a compaction.

import { countEvent } from '../counters.mjs';
import { runHook } from '../hook-io.mjs';
import { refreshState, summaryInstruction } from '../state.mjs';

// [SCOPE 093 / T012] BEGIN — compaction entry
// MODIFIED-BY [SCOPE 093 / T015] — state file write and summary instruction
// MODIFIED-BY [SCOPE 093 / T032] — the compaction counted
await runHook('PreCompact', {
  whenOn({ input, root, sessionId }) {
    try {
      refreshState(root);
    } catch {
      /* the file as last written still stands, and the instruction still goes out */
    }
    countEvent(root, 'compaction', { by: input.trigger === 'manual' ? 'manual' : 'auto' }, { sessionId });
    return summaryInstruction(root);
  },
});
// [SCOPE 093 / T012] END
