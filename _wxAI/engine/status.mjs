// Context Engine: the status of one session (SCOPE-093 FR-029).
//
// This is the only engine interface another program (the wxKanban IDE) reads. Two ways, same shape:
//   node _wxAI/engine/cli.mjs status --json [--session <id>]   worked out at that moment; always right
//   the file named in `file`                                    for watching; written after a trim, an area
//                                                               load, a compaction, a session start and the
//                                                               end of a turn, while the engine is on
// Both are for reading only: nothing in the engine takes an order from the file. It is made with no
// network call and no model call. Names, sizes and paths only, never the content of an output.
//
// Shape, version 1. A new field may be added within a version; a field that changes its meaning or
// goes away raises `version`.
//   version     1
//   updated     when this was worked out, in milliseconds since 1970
//   project     path of the working tree
//   session     session id
//   file        path of this session's status file (it may not exist yet)
//   transcript  path of the session's transcript, or null when not known yet
//   engine      { state: "on"|"off", offBy: null|"project"|"session"|"environment" }
//   trim        { state: "on"|"off", offBy: the same, or "tamper"|"probe" }
//   fill        { tokens, window, percent } of the context (tokens; percent is a whole number), or null
//               when nothing was counted yet, as right after a compaction
//   trimmed     [{ at, kind: "read"|"bash"|"grep", before, after, path }], oldest first; sizes in
//               characters; path is the saved original. One that was removed is not listed.
//   areas       [{ name, size }], the areas now in the main context; size in characters
//   restart     { at, fill, mode: "auto"|"ask" }, a clean restart that waits, or null
// Four characters are about one token.

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { contextFill, rowsBackward } from './fill.mjs';
import { areaSizes } from './first-touch.mjs';
import { appendPrivate, sessionDir, writePrivate } from './paths.mjs';
import { readRequest } from './restart.mjs';
import { readRestartSettings, readSwitches } from './settings.mjs';

// [SCOPE 093 / T031] BEGIN — the shape's version and the files in a session's folder
export const STATUS_VERSION = 1;
export const statusFile = (root, sessionId, env = process.env) => join(sessionDir(root, sessionId, env), 'status.json');
const trimsFile = (root, sessionId, env) => join(sessionDir(root, sessionId, env), 'trims.jsonl');
const KINDS = ['read', 'bash', 'grep'];
// [SCOPE 093 / T031] END

// [SCOPE 093 / T031] BEGIN — note one trimmed output, and read the notes back; one whose original is gone is left out
export function noteTrim(root, sessionId, { kind, before, after, path }, env = process.env, now = Date.now()) {
  appendPrivate(trimsFile(root, sessionId, env), JSON.stringify({ at: now, kind, before, after, path }), env);
}

function trimmedOutputs(root, sessionId, env) {
  const file = trimsFile(root, sessionId, env);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').flatMap((line) => {
    try {
      const { at, kind, before, after, path } = JSON.parse(line);
      const good = [at, before, after].every(Number.isFinite) && KINDS.includes(kind) && typeof path === 'string' && existsSync(path);
      return good ? [{ at, kind, before, after, path }] : [];
    } catch {
      return [];
    }
  });
}
// [SCOPE 093 / T031] END

// [SCOPE 093 / T031] BEGIN — the status as last written; anything unreadable is empty
function lastWritten(root, sessionId, env) {
  try {
    const status = JSON.parse(readFileSync(statusFile(root, sessionId, env), 'utf8'));
    return status?.version === STATUS_VERSION ? status : {};
  } catch {
    return {};
  }
}

function measure(root, transcript) {
  if (!transcript || !existsSync(transcript)) return null;
  const fill = contextFill(rowsBackward(transcript), readRestartSettings(root).contextWindow);
  return fill && { ...fill, percent: Math.round(fill.percent) };
}
// [SCOPE 093 / T031] END

// [SCOPE 093 / T031] BEGIN — work the status out; keepFill takes the last written fill in place of reading the transcript
export function buildStatus(root, sessionId, { transcript = null, keepFill = false, env = process.env, now = Date.now() } = {}) {
  const last = lastWritten(root, sessionId, env);
  const path = transcript || (typeof last.transcript === 'string' ? last.transcript : null);
  const switches = readSwitches(root, { sessionId, env });
  return {
    version: STATUS_VERSION,
    updated: now,
    project: resolve(root),
    session: sessionId,
    file: statusFile(root, sessionId, env),
    transcript: path,
    engine: { state: switches.engine, offBy: switches.engineOffBy },
    trim: { state: switches.trim, offBy: switches.trimOffBy },
    fill: keepFill && last.fill ? last.fill : measure(root, path),
    trimmed: trimmedOutputs(root, sessionId, env),
    areas: areaSizes(root, sessionId, env),
    restart: readRequest(root, sessionId, env),
  };
}

/** Keep the file current. For hooks: a failure here must never cost the hook its own work. */
export function keepStatus(root, sessionId, options = {}) {
  if (!sessionId) return;
  try {
    const env = options.env ?? process.env;
    writePrivate(statusFile(root, sessionId, env), `${JSON.stringify(buildStatus(root, sessionId, options), null, 2)}\n`, env);
  } catch {
    /* the command still works the status out */
  }
}
// [SCOPE 093 / T031] END

// [SCOPE 093 / T031] BEGIN — the status as text; the newest trimmed outputs only, as a model may read this too
const SHOWN = 10;
const n = (value) => value.toLocaleString('en-US');

export function statusLines(status) {
  const { fill, trimmed, areas, restart, trim } = status;
  const hidden = trimmed.length - SHOWN;
  return [
    `Trim: ${trim.state}${trim.offBy ? ` (${trim.offBy})` : ''}`,
    fill ? `Context: ${fill.percent}% full (${n(fill.tokens)} of ${n(fill.window)} tokens)` : 'Context: not counted yet',
    `Trimmed outputs: ${trimmed.length}`,
    ...(hidden > 0 ? [`- ${hidden} earlier (--json lists them)`] : []),
    ...trimmed.slice(-SHOWN).map((t) => `- ${t.kind}: ${n(t.before)} characters cut to ${n(t.after)}, original: ${t.path}`),
    `Loaded areas: ${areas.length}`,
    ...areas.map((a) => `- ${a.name}: ${n(a.size)} characters, about ${n(Math.round(a.size / 4))} tokens`),
    restart ? `Restart: waiting (asked for at ${restart.fill}% full, ${restart.mode === 'auto' ? 'automatic' : 'asks first'})` : 'Restart: none waiting',
  ];
}
// [SCOPE 093 / T031] END
