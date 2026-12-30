// Context Engine: what the five hook entry files share (SCOPE-093 FR-015; plan P3).
//
// A hook reads its input, reads the switches, and acts only when the engine is on. Any failure ends
// in exit code 0 with no output: a broken engine must never stop a tool call, a session or a
// compaction.

import { mayAct } from './once.mjs';
import { projectRoot } from './paths.mjs';
import { readSwitches } from './settings.mjs';

// [SCOPE 093 / T012] BEGIN — read the hook input from stdin
async function readInput() {
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const part of process.stdin) text += part;
  return JSON.parse(text);
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — a compaction hook may only add text; anything that could block it is dropped
export function outputText(event, result) {
  if (result === undefined || result === null) return '';
  if (event === 'PreCompact') return typeof result === 'string' ? result : '';
  return typeof result === 'string' ? result : JSON.stringify(result);
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — run one hook: `whenOn` acts, `whenOff` may only give a notice
// MODIFIED-BY [SCOPE 093 / T033] — a second copy of the engine stays silent
export async function runHook(event, { whenOn, whenOff } = {}) {
  let text = '';
  try {
    const input = await readInput();
    const root = projectRoot(process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd());
    const sessionId = typeof input.session_id === 'string' && input.session_id ? input.session_id : undefined;
    if (!mayAct(event, { root, sessionId, toolUseId: input.tool_use_id })) return;
    const switches = readSwitches(root, { sessionId });
    const act = switches.engine === 'on' ? whenOn : whenOff;
    text = outputText(event, await act?.({ input, root, sessionId, switches }));
  } catch {
    text = '';
  }
  if (text) process.stdout.write(text);
  process.exitCode = 0;
}
// [SCOPE 093 / T012] END
