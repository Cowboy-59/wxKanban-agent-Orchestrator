// Context Engine: what is counted, and the counts added up (SCOPE-093 FR-028).
//
// The hooks count through here into the local engine log (log.mjs: numbers and fixed labels only).
// Trims, restores and clean restarts are logged where they happen (hooks/post-tool.mjs, restart.mjs);
// this file adds compactions, areas, helper start sizes and turns. The one thing written with the
// engine off is the end of a turn, one row: without it there is nothing to compare "on" against.

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tokensOf } from './fill.mjs';
import { logRow } from './log.mjs';
import { ensurePrivateDir, pathId, sessionDir, writePrivate } from './paths.mjs';

// [SCOPE 093 / T032] BEGIN — count one thing; a count must never cost the hook its own work
export function countEvent(root, event, fields, { sessionId, env = process.env, now = Date.now() } = {}) {
  try {
    logRow(root, event, fields, { sessionId, env, now });
  } catch {
    /* not counted */
  }
}
// [SCOPE 093 / T032] END

// [SCOPE 093 / T032] BEGIN — the end of a turn; the session's folder is made, as its name tells weekly.mjs the session id
export function countTurn(root, sessionId, engine, env = process.env) {
  if (!sessionId) return;
  try {
    ensurePrivateDir(sessionDir(root, sessionId, env), env);
  } catch {
    return;
  }
  countEvent(root, 'turn', { engine }, { sessionId, env });
}
// [SCOPE 093 / T032] END

// [SCOPE 093 / T032] BEGIN — a helper's start size: the tokens of its first request, read from the head of its transcript
const PART = 256 * 1024;
const MAX_HEAD = 16 * 1024 * 1024;

export function startSize(file) {
  const fd = openSync(file, 'r');
  try {
    let rest = Buffer.alloc(0);
    const part = Buffer.alloc(PART);
    for (let at = 0; at < MAX_HEAD; ) {
      const got = readSync(fd, part, 0, PART, at);
      if (!got) return null;
      at += got;
      rest = Buffer.concat([rest, part.subarray(0, got)]);
      const end = rest.lastIndexOf(10);
      if (end < 0) continue;
      for (const line of rest.subarray(0, end).toString('utf8').split('\n')) {
        let tokens = null;
        try {
          tokens = tokensOf(JSON.parse(line));
        } catch {
          /* a damaged line */
        }
        if (tokens) return tokens;
      }
      rest = Buffer.from(rest.subarray(end + 1));
    }
    return null;
  } finally {
    closeSync(fd);
  }
}
// [SCOPE 093 / T032] END

// [SCOPE 093 / T032] BEGIN — count each helper of the session once, when its first request is on disk
export function countHelpers(root, sessionId, transcript, env = process.env) {
  if (!sessionId || typeof transcript !== 'string') return;
  try {
    const dir = join(dirname(transcript), sessionId, 'subagents');
    if (!existsSync(dir)) return;
    const file = join(sessionDir(root, sessionId, env), 'helpers.json');
    let known = [];
    try {
      known = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      /* none counted yet */
    }
    const counted = new Set(Array.isArray(known) ? known : []);
    const sizes = [];
    for (const name of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
      if (!/(?:^|[\\/])agent-[^\\/]+\.jsonl$/.test(name)) continue;
      const id = pathId(`/${name}`);
      if (counted.has(id)) continue;
      const tokens = startSize(join(dir, name));
      if (!tokens) continue;
      counted.add(id);
      sizes.push(tokens);
    }
    if (!sizes.length) return;
    // The list first: a helper may be missed, never counted twice.
    writePrivate(file, `${JSON.stringify([...counted])}\n`, env);
    for (const tokens of sizes) countEvent(root, 'helper', { tokens }, { sessionId, env });
  } catch {
    /* not counted */
  }
}
// [SCOPE 093 / T032] END

// [SCOPE 093 / T032] BEGIN — middle value of a list of numbers; null for an empty one
export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
// [SCOPE 093 / T032] END

// [SCOPE 093 / T032] BEGIN — log rows added up: a week, or one session's rows. Four characters are about one token
export const TOKEN_CHARS = 4;
const OUTPUT_KINDS = ['read', 'bash', 'grep'];

export function addUp(rows) {
  const of = (event) => rows.filter((r) => r.event === event);
  const sum = (list, value) => list.reduce((total, r) => total + value(r), 0);
  const trims = of('trim');
  const restores = of('restore');
  const helpers = of('helper').map((r) => r.tokens);
  const areas = of('area');
  const tokens = (list) => Math.round(sum(list, (r) => r.before - r.after) / TOKEN_CHARS);
  return {
    sessions: new Set(rows.map((r) => r.session).filter((v) => v !== undefined)).size,
    tokensTrimmed: tokens(trims),
    kinds: Object.fromEntries(OUTPUT_KINDS.map((kind) => {
      const cut = trims.filter((r) => r.kind === kind);
      const back = restores.filter((r) => r.kind === kind).length;
      return [kind, { trims: cut.length, tokensTrimmed: tokens(cut), restores: back, restoreRate: cut.length ? back / cut.length : null }];
    })),
    // A read of the originals' folder that names no single one.
    restoresOfUnknownKind: restores.filter((r) => r.kind === 'unknown').length,
    compactions: { manual: of('compaction').filter((r) => r.by === 'manual').length, auto: of('compaction').filter((r) => r.by === 'auto').length },
    cleanRestarts: of('restart').filter((r) => r.step === 'carried-out').length,
    helpers: { count: helpers.length, medianStart: median(helpers), largestStart: helpers.length ? Math.max(...helpers) : null },
    areas: { count: areas.length, tokens: Math.round(sum(areas, (r) => r.size) / TOKEN_CHARS) },
  };
}
// [SCOPE 093 / T032] END
