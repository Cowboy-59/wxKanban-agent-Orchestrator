// Context Engine: budget on ranged reads of one file (SCOPE-093 FR-018).
//
//   ~/.wxai/engine/<repo-id>/sessions/<session-id>/reads/<file-id>          one line per ranged read
//                                                        <file-id>.refused  the one refusal was given
//
// Reads are counted after they succeeded, so a read that another hook refused, or that failed, is
// not a read. Lines are appended and the refusal file is created in one step: parallel calls lose no
// count and never get a second refusal.

import { statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { budgetRefusal } from './marker.mjs';
import { appendPrivate, ensurePrivateDir, pathId, sessionDir } from './paths.mjs';

// [SCOPE 093 / T022] BEGIN — a read of a part of the file, and where its file is counted
export function isRangedRead(toolInput) {
  return typeof toolInput?.file_path === 'string' && (toolInput.offset != null || toolInput.limit != null);
}

const readsDir = (root, sessionId, env) => join(sessionDir(root, sessionId, env), 'reads');
const counterFile = (root, { sessionId, toolInput, cwd = root }, env) => join(readsDir(root, sessionId, env), pathId(resolve(cwd, toolInput.file_path)));
// [SCOPE 093 / T022] END

// [SCOPE 093 / T022] BEGIN — count one ranged read that gave text
export function countRangedRead(root, { sessionId, toolInput, response, cwd }, env = process.env) {
  if (!sessionId || !isRangedRead(toolInput) || response?.type !== 'text') return;
  appendPrivate(counterFile(root, { sessionId, toolInput, cwd }, env), '1', env);
}
// [SCOPE 093 / T022] END

// [SCOPE 093 / T022] BEGIN — the refusal text for the first ranged read past the budget; null for every other read
export function overBudget(root, { sessionId, toolInput, cwd, budget }, env = process.env) {
  if (!sessionId || !isRangedRead(toolInput)) return null;
  const file = counterFile(root, { sessionId, toolInput, cwd }, env);
  const count = (statSync(file, { throwIfNoEntry: false })?.size ?? 0) / 2;
  if (count < budget) return null;
  ensurePrivateDir(readsDir(root, sessionId, env), env);
  try {
    writeFileSync(`${file}.refused`, '', { flag: 'wx', mode: 0o600 });
  } catch {
    // Already refused once, or it cannot be noted: a second refusal is worse than none.
    return null;
  }
  return budgetRefusal(count);
}
// [SCOPE 093 / T022] END
