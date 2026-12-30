#!/usr/bin/env node
// Context Engine, PreToolUse hook for Read, Edit and Write. SCOPE-093 FR-015, FR-018, FR-024, FR-026.
// Refuses one ranged read of a file once the session is past its budget for that file, and, while
// tool results cannot be replaced, whole-file reads over the limit. A call that is not refused may
// add its area's digest and rules, on the first file touched in that area. It never allows a call:
// the permission rules decide that as before.

import { countEvent } from '../counters.mjs';
import { refuseWholeRead } from '../fallback.mjs';
import { firstTouch } from '../first-touch.mjs';
import { runHook } from '../hook-io.mjs';
import { overBudget } from '../read-budget.mjs';
import { readLimits } from '../settings.mjs';
import { keepStatus } from '../status.mjs';

// [SCOPE 093 / T012] BEGIN — before-tool entry
// MODIFIED-BY [SCOPE 093 / T022] — the ranged-read budget
// MODIFIED-BY [SCOPE 093 / T023] — the fallback refusal
// MODIFIED-BY [SCOPE 093 / T027] — the area, on first touch
// MODIFIED-BY [SCOPE 093 / T031] — the session's status
// MODIFIED-BY [SCOPE 093 / T032] — the area counted
await runHook('PreToolUse', {
  async whenOn({ input, root, sessionId, switches }) {
    if (!['Read', 'Edit', 'Write'].includes(input.tool_name)) return undefined;
    const call = { toolInput: input.tool_input ?? {}, cwd: input.cwd || root };
    if (input.tool_name === 'Read') {
      const limits = readLimits(root);
      const refusal =
        (switches.trimOffBy === 'probe' ? refuseWholeRead({ ...call, limit: limits.trimLimit }) : null) ??
        overBudget(root, { ...call, sessionId, budget: limits.rangedReadBudget });
      if (refusal) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: refusal } };
    }
    const area = await firstTouch(root, { ...call, sessionId, agentId: input.agent_id });
    if (area) {
      countEvent(root, 'area', { reader: input.agent_id ? 'helper' : 'main', size: area.length }, { sessionId });
      keepStatus(root, sessionId, { transcript: input.transcript_path, keepFill: true });
    }
    return area ? { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: area } } : undefined;
  },
});
// [SCOPE 093 / T012] END
