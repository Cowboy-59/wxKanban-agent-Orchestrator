// Context Engine: the local engine log (SCOPE-093 FR-028).
//
// One JSON row per line in ~/.wxai/engine/<repo-id>/engine.log. A row holds numbers and the fixed
// labels listed in EVENTS, plus the local account name on a switch change. Anything else throws, so
// free text, a path or a file name can never be written. Nothing here sends the log anywhere.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { appendPrivate, logFile } from './paths.mjs';

// [SCOPE 093 / T012] BEGIN — every event a row may carry: a list is a set of fixed labels, 'number' a count
// MODIFIED-BY [SCOPE 093 / T020] — originals
// MODIFIED-BY [SCOPE 093 / T021] — trim, restore
// MODIFIED-BY [SCOPE 093 / T029] — restart
// MODIFIED-BY [SCOPE 093 / T032] — compaction, area, helper, turn
export const EVENTS = {
  switch: { setting: ['engine', 'trim'], scope: ['project', 'session', 'environment'], value: ['on', 'off'], account: 'account' },
  // T013: a failed file check (how many files differ) and a failed behavior probe.
  tamper: { files: 'number' },
  probe: { replace: ['ok', 'failed'], refuse: ['ok', 'failed'], start: ['ok', 'failed'], summary: ['ok', 'failed'] },
  // T020: saved originals removed, by the wipe command or because their session's transcript is gone.
  originals: { removed: ['wipe', 'expired'], files: 'number' },
  // T021: a trimmed result (sizes in characters), and a read of a saved original (what it was, what read it).
  trim: { kind: ['read', 'bash', 'grep'], before: 'number', after: 'number' },
  restore: { kind: ['read', 'bash', 'grep', 'unknown'], by: ['read', 'bash', 'grep'] },
  // T029: a clean restart at a task boundary; fill is the percent of the window.
  restart: { step: ['requested', 'no-next-step', 'carried-out'], fill: 'number' },
  // T032: a compaction; an area added to a context (characters); a helper's first request (tokens); the
  // end of a turn, with the engine on or off, so that the two can be compared.
  compaction: { by: ['manual', 'auto'] },
  area: { reader: ['main', 'helper'], size: 'number' },
  helper: { tokens: 'number' },
  turn: { engine: ['on', 'off'] },
};
const COMMON = { at: 'number', session: 'number' };
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — local operating-system account name
export function accountName() {
  try {
    return userInfo().username;
  } catch {
    return 'unknown';
  }
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — a session as a number, so rows can be counted per session without its id
export function sessionNumber(sessionId) {
  return Number.parseInt(createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 12), 16);
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — reject any row that is not numbers and fixed labels; the message never repeats the value
export function checkRow(row) {
  const fields = Object.hasOwn(EVENTS, row?.event) ? EVENTS[row.event] : null;
  if (!fields) throw new Error('engine log: unknown event');
  for (const [name, value] of Object.entries(row)) {
    if (name === 'event') continue;
    const rule = Object.hasOwn(fields, name) ? fields[name] : Object.hasOwn(COMMON, name) ? COMMON[name] : null;
    if (!rule) throw new Error('engine log: unknown field');
    const ok = rule === 'number' ? Number.isFinite(value) && value >= 0 : rule === 'account' ? value === accountName() : rule.includes(value);
    if (!ok) throw new Error(`engine log: field "${name}" is not a number or a fixed label`);
  }
  for (const name of ['at', ...Object.keys(fields)]) {
    if (!Object.hasOwn(row, name)) throw new Error(`engine log: field "${name}" is missing`);
  }
  return row;
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — append one checked row
export function logRow(root, event, fields = {}, { sessionId, env = process.env, now = Date.now() } = {}) {
  const row = { at: now, event, ...fields };
  if (sessionId) row.session = sessionNumber(sessionId);
  if (event === 'switch') row.account = accountName();
  appendPrivate(logFile(root, env), JSON.stringify(checkRow(row)), env);
  return row;
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — read the log back; a damaged line is skipped
export function readLog(root, env = process.env) {
  const file = logFile(root, env);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').flatMap((line) => {
    try {
      return line ? [JSON.parse(line)] : [];
    } catch {
      return [];
    }
  });
}
// [SCOPE 093 / T012] END
