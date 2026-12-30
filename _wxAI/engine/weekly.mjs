// Context Engine: the weekly figure for this developer and project (SCOPE-093 FR-014, FR-028).
//
// Worked out on this machine from two local files: the engine log (counters.mjs), and the agent-run
// log of the kit when there is one, read only and with its row shape as it is. Nothing is sent, and
// no limit changes by itself: a note says which limit to change by hand.
//
// On against off: the middle cache-read size of a session turn, per model family. An agent-run row
// names no session, but its id is a hash of session id and turn number, so the ids are worked out
// again from the names of the session folders. A turn has the state its session's `turn` row gives.
// A turn from before the first engine log row counts as off. Any other turn is left out, and counted.
//
// Each session folder that was counted gets a stamp with the time. Only after that may retention remove
// the session's small files (originals.mjs). No figure here is read from those files.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { addUp, median } from './counters.mjs';
import { accountName, readLog, sessionNumber } from './log.mjs';
import { noteCounted } from './originals.mjs';
import { repoDir } from './paths.mjs';

// [SCOPE 093 / T032] BEGIN — the measure's fixed numbers
const DAY = 24 * 60 * 60 * 1000;
export const WEEK = 7 * DAY;
export const MIN_TURNS = 200;
const MOST_RESTORES = 0.1;
const MISSES = 50;
// [SCOPE 093 / T032] END

// [SCOPE 093 / T032] BEGIN — the kit's agent-run log; null where there is no kit or no log
async function agentRuns(root) {
  const kit = [join(root, '_wxAI'), dirname(dirname(fileURLToPath(import.meta.url)))].map((d) => join(d, 'routing', 'capture-worker.mjs')).find((f) => existsSync(f));
  if (!kit) return null;
  const { LOG_REL, deterministicId } = await import(pathToFileURL(kit).href);
  const file = join(root, LOG_REL);
  if (!existsSync(file)) return null;
  const rows = new Map();
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    try {
      const row = JSON.parse(line);
      const at = Date.parse(row.endtime);
      if (typeof row.id === 'string' && Number.isFinite(at)) rows.set(row.id, { kind: row.kind, model: row.model, cacheRead: row.cachereadtokens, at });
    } catch {
      /* an empty or damaged line */
    }
  }
  return { rows, deterministicId };
}
// [SCOPE 093 / T032] END

// [SCOPE 093 / T032] BEGIN — "claude-opus-5-6" and "us.anthropic.claude-opus-5" are one family
export function modelFamily(model) {
  return /claude-(?:[\d-]+-)?([a-z]+)/.exec(String(model))?.[1] ?? String(model);
}
// [SCOPE 093 / T032] END

// [SCOPE 093 / T032] BEGIN — sort the session turns into engine on and engine off
function splitTurns({ rows, deterministicId }, log, sessionIds) {
  const states = new Map();
  for (const r of log) {
    if (r.event !== 'turn') continue;
    if (!states.has(r.session)) states.set(r.session, []);
    states.get(r.session).push(r);
  }
  const stateOf = new Map();
  for (const sessionId of sessionIds) {
    const turns = states.get(sessionNumber(sessionId));
    if (!turns) continue;
    for (let i = 0, missed = 0; missed < MISSES; i++) {
      const id = deterministicId(`${sessionId}|turn|${i}`);
      const row = rows.get(id);
      missed = row ? 0 : missed + 1;
      if (row) stateOf.set(id, (turns.find((t) => t.at >= row.at) ?? turns.at(-1)).engine);
    }
  }
  const start = log.reduce((least, r) => Math.min(least, r.at), Number.POSITIVE_INFINITY);
  const split = { on: [], off: [], leftOut: 0 };
  for (const [id, row] of rows) {
    if (row.kind !== 'session' || !Number.isFinite(row.cacheRead)) continue;
    const state = stateOf.get(id) ?? (row.at < start ? 'off' : null);
    if (state) split[state].push(row);
    else split.leftOut += 1;
  }
  return split;
}
// [SCOPE 093 / T032] END

// [SCOPE 093 / T032] BEGIN — one side of the comparison: the last week, reaching further back until there are enough turns
function side(rows, now) {
  const newest = [...rows].sort((a, b) => b.at - a.at);
  const week = newest.filter((r) => r.at > now - WEEK).length;
  const used = newest.slice(0, Math.max(week, MIN_TURNS));
  return { turns: used.length, medianCacheRead: median(used.map((r) => r.cacheRead)), since: used.length ? used.at(-1).at : null, enough: used.length >= MIN_TURNS };
}

function compare(split, now) {
  const families = [...new Set([...split.on, ...split.off].map((r) => modelFamily(r.model)))].sort();
  return families.map((family) => {
    const of = (rows) => side(rows.filter((r) => modelFamily(r.model) === family), now);
    const off = of(split.off);
    const on = of(split.on);
    const change = off.enough && on.enough && off.medianCacheRead ? (on.medianCacheRead - off.medianCacheRead) / off.medianCacheRead : null;
    return { family, off, on, change };
  });
}
// [SCOPE 093 / T032] END

// [SCOPE 093 / T041] BEGIN — stamp the counted sessions; a folder that cannot be stamped keeps its files, and the figure stands
function stampCounted(sessions, names, at, env) {
  for (const name of names) {
    try {
      noteCounted(join(sessions, name), at, env);
    } catch {
      /* no stamp: retention leaves this session's files */
    }
  }
}
// [SCOPE 093 / T041] END

// [SCOPE 093 / T032] BEGIN — the weekly figure as data
// MODIFIED-BY [SCOPE 093 / T041] — stamps the sessions it counted, with the time before it began to read
export async function weeklyFigure(root, { env = process.env, now = Date.now() } = {}) {
  const began = Date.now();
  const sessions = join(repoDir(root, env), 'sessions');
  const names = existsSync(sessions) ? readdirSync(sessions) : [];
  const log = readLog(root, env);
  const counts = addUp(log.filter((r) => r.at > now - WEEK && r.at <= now));
  const runs = await agentRuns(root);
  const split = runs ? splitTurns(runs, log, names) : null;
  stampCounted(sessions, names, began, env);
  return {
    developer: accountName(),
    from: now - WEEK,
    to: now,
    ...counts,
    tooManyRestores: Object.entries(counts.kinds).filter(([, k]) => k.restoreRate !== null && k.restoreRate >= MOST_RESTORES).map(([kind]) => kind),
    onAgainstOff: split ? { families: compare(split, now), turnsLeftOut: split.leftOut } : null,
  };
}
// [SCOPE 093 / T032] END

// [SCOPE 093 / T032] BEGIN — the weekly figure as lines for a person
const number = (n) => Math.round(n).toLocaleString('en-US');
const percent = (n) => `${(n * 100).toFixed(1)}%`;
const day = (at) => new Date(at).toISOString().slice(0, 10);

function sideText(s) {
  if (!s.turns) return 'no turns';
  return `${number(s.medianCacheRead)} (${s.turns} turns since ${day(s.since)}${s.enough ? '' : `, too few: ${MIN_TURNS} needed`})`;
}

export function weeklyLines(w) {
  const lines = [
    `Context engine, week ${day(w.from)} to ${day(w.to)}, ${w.developer}, ${w.sessions} session(s). About 4 characters per token.`,
    `Tokens trimmed: ${number(w.tokensTrimmed)}`,
    ...Object.entries(w.kinds).map(([kind, k]) => `- ${kind}: ${number(k.tokensTrimmed)} tokens in ${k.trims} trim(s), ${k.restores} read again (${k.restoreRate === null ? 'no rate' : percent(k.restoreRate)})`),
  ];
  if (w.restoresOfUnknownKind) lines.push(`- of unknown kind: ${w.restoresOfUnknownKind} read again`);
  if (w.tooManyRestores.length) lines.push(`Restore rate is not under ${percent(MOST_RESTORES)} for: ${w.tooManyRestores.join(', ')}. Raise the trim limit by hand if this goes on.`);
  lines.push(
    `Compactions: ${w.compactions.manual} manual, ${w.compactions.auto} automatic`,
    `Clean restarts: ${w.cleanRestarts}`,
    `Helpers: ${w.helpers.count}${w.helpers.count ? `, start size ${number(w.helpers.medianStart)} tokens (middle), ${number(w.helpers.largestStart)} (largest)` : ''}`,
    `Areas loaded: ${w.areas.count}, ${number(w.areas.tokens)} tokens`,
  );
  if (!w.onAgainstOff) return [...lines, 'Engine on against off: no agent-run log here, so nothing to compare.'];
  lines.push('Engine on against off, cache-read tokens per session turn (middle value):');
  for (const f of w.onAgainstOff.families) lines.push(`- ${f.family}: off ${sideText(f.off)}; on ${sideText(f.on)}; change ${f.change === null ? 'not known yet' : `${f.change > 0 ? '+' : ''}${percent(f.change)}`}`);
  if (w.onAgainstOff.turnsLeftOut) lines.push(`- ${w.onAgainstOff.turnsLeftOut} turn(s) left out: the engine's state in them is not known`);
  return lines;
}
// [SCOPE 093 / T032] END
