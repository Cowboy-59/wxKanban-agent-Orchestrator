#!/usr/bin/env node
// Context Engine, PostToolUse hook for Read, Bash and Grep. SCOPE-093 FR-015, FR-017, FR-018.
// Replaces an oversized result with a shortened one and logs it; notes a read of a saved original;
// counts ranged reads for the budget in pre-read.mjs.

import { runHook } from '../hook-io.mjs';
import { logRow } from '../log.mjs';
import { countRangedRead } from '../read-budget.mjs';
import { readLimits } from '../settings.mjs';
import { keepStatus, noteTrim } from '../status.mjs';
import { KINDS, restoredKind, trimResult } from '../trim.mjs';

// [SCOPE 093 / T021] BEGIN — a log row must never cost the model its result
function count(root, event, fields, sessionId) {
  try {
    logRow(root, event, fields, { sessionId });
  } catch {
    /* not counted */
  }
}
// [SCOPE 093 / T021] END

// [SCOPE 093 / T022] BEGIN — a ranged read for the budget, trim on or off; a failure must not stop the trim
function countRead(root, read) {
  try {
    countRangedRead(root, read);
  } catch {
    /* not counted */
  }
}
// [SCOPE 093 / T022] END

// [SCOPE 093 / T031] BEGIN — the trimmed output in the session's status; the fill is measured at the end of a turn
function showTrim(root, sessionId, trimmed, transcript) {
  try {
    noteTrim(root, sessionId, trimmed);
  } catch {
    /* not listed */
  }
  keepStatus(root, sessionId, { transcript, keepFill: true });
}
// [SCOPE 093 / T031] END

// [SCOPE 093 / T012] BEGIN — tool result entry
// MODIFIED-BY [SCOPE 093 / T021] — the trim
// MODIFIED-BY [SCOPE 093 / T022] — ranged reads counted
// MODIFIED-BY [SCOPE 093 / T031] — the session's status
await runHook('PostToolUse', {
  whenOn({ input, root, sessionId, switches }) {
    const tool = input.tool_name;
    if (tool === 'Read') countRead(root, { sessionId, toolInput: input.tool_input, response: input.tool_response, cwd: input.cwd || root });
    if (switches.trim !== 'on' || !Object.hasOwn(KINDS, tool ?? '')) return undefined;
    const call = { tool, toolInput: input.tool_input ?? {}, cwd: input.cwd || root };
    const kind = restoredKind(call);
    if (kind) {
      count(root, 'restore', { kind, by: KINDS[tool] }, sessionId);
      return undefined;
    }
    const trimmed = trimResult(root, { ...call, response: input.tool_response, toolUseId: input.tool_use_id, sessionId, transcript: input.transcript_path, limit: readLimits(root).trimLimit });
    if (!trimmed) return undefined;
    count(root, 'trim', { kind: KINDS[tool], before: trimmed.before, after: trimmed.after }, sessionId);
    showTrim(root, sessionId, { kind: KINDS[tool], ...trimmed }, input.transcript_path);
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: trimmed.output } };
  },
});
// [SCOPE 093 / T012] END
