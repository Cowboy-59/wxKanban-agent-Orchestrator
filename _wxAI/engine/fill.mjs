// Context Engine: how full the context is (SCOPE-093 FR-025).
//
// Claude Code writes the token counts of every answer into the session's transcript. The newest one
// after the last compaction is the context as it stands. Only the counts and the model's name are used.

import { readFileSync } from 'node:fs';

// [SCOPE 093 / T029] BEGIN — window sizes, when the project file sets none (contextWindow in .wxai/engine.json)
// Automatic compaction was seen at 166,000 to 178,000 tokens on models with a larger window, so
// 200,000 is the working size unless the model's name or the count itself says more.
const WINDOW = 200_000;
const LARGE_WINDOW = 1_000_000;
// [SCOPE 093 / T029] END

// [SCOPE 093 / T029] BEGIN — main-conversation rows of a transcript, newest first; a damaged line is skipped
export function* rowsBackward(file) {
  const lines = readFileSync(file, 'utf8').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    let row = null;
    try {
      row = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (row && typeof row === 'object' && row.isSidechain !== true) yield row;
  }
}
// [SCOPE 093 / T029] END

// [SCOPE 093 / T029] BEGIN — tokens in context after one answer; null when the row holds no real count
// MODIFIED-BY [SCOPE 093 / T032] — exported for a helper's start size
export function tokensOf(row) {
  const usage = row.type === 'assistant' && row.message?.model !== '<synthetic>' ? row.message?.usage : null;
  if (!usage) return null;
  const count = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  return count(usage.input_tokens) + count(usage.cache_creation_input_tokens) + count(usage.cache_read_input_tokens) || null;
}
// [SCOPE 093 / T029] END

// [SCOPE 093 / T029] BEGIN — context fill: tokens, window and percent; null when nothing was counted since the last compaction
export function contextFill(rows, contextWindow = null) {
  for (const row of rows) {
    if (row.type === 'system' && row.subtype === 'compact_boundary') return null;
    const tokens = tokensOf(row);
    if (tokens === null) continue;
    const large = tokens > WINDOW || [row.requestedModel, row.message.model].some((m) => typeof m === 'string' && m.includes('[1m]'));
    const window = contextWindow ?? (large ? LARGE_WINDOW : WINDOW);
    return { tokens, window, percent: (tokens / window) * 100 };
  }
  return null;
}
// [SCOPE 093 / T029] END
