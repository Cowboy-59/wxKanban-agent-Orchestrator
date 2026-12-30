// Context Engine: the switches (SCOPE-093 FR-015; plan P4).
//
// On by default. Off when any of these says off; an "on" never overrides an "off" elsewhere:
//   project      .wxai/engine.json          {"engine":"on"|"off","trim":"on"|"off"}
//   session      switches.json in the session's folder, gone with the next session
//   environment  WXAI_ENGINE=off at launch
// The limits are in the project file too: {"trimLimit":20000,"rangedReadBudget":6}. No limit changes by itself.
// So are the clean-restart settings: {"restartLevel":50,"restart":"auto"|"ask","contextWindow":200000}.
// Nothing here touches Claude Code's automatic compaction.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { logRow } from './log.mjs';
import { sessionDir, treeDir, writePrivate } from './paths.mjs';

// [SCOPE 093 / T012] BEGIN — switch names and files
export const PROJECT_FILE = '.wxai/engine.json';
export const SWITCH_VARIABLE = 'WXAI_ENGINE';
const SWITCHES = ['engine', 'trim'];
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — read a small JSON object; missing or damaged reads as empty
function readObject(file) {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — where a session's own switches are kept
function sessionFile(root, sessionId, env) {
  return join(sessionDir(root, sessionId, env), 'switches.json');
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T013] BEGIN — the session-start check's verdict on the trim: 'tamper', 'probe' or null; no switch overrides it
function guardOf(root, sessionId, env) {
  const by = readObject(join(sessionDir(root, sessionId, env), 'guard.json')).trimOffBy;
  return by === 'tamper' || by === 'probe' ? by : null;
}

export function setGuard(root, sessionId, trimOffBy, env = process.env) {
  if (guardOf(root, sessionId, env) === trimOffBy) return;
  writePrivate(join(sessionDir(root, sessionId, env), 'guard.json'), `${JSON.stringify({ trimOffBy })}\n`, env);
}
// [SCOPE 093 / T013] END

// [SCOPE 093 / T012] BEGIN — the switches as they stand, and which one turned each off
export function readSwitches(root, { sessionId, env = process.env } = {}) {
  const project = readObject(join(root, PROJECT_FILE));
  const session = sessionId ? readObject(sessionFile(root, sessionId, env)) : {};
  const environment = String(env[SWITCH_VARIABLE] ?? '').trim().toLowerCase() === 'off' ? { engine: 'off' } : {};
  const offBy = (name) =>
    project[name] === 'off' ? 'project' : session[name] === 'off' ? 'session' : environment[name] === 'off' ? 'environment' : null;
  const engineOffBy = offBy('engine');
  const trimOffBy = engineOffBy ?? offBy('trim') ?? (sessionId ? guardOf(root, sessionId, env) : null);
  return { engine: engineOffBy ? 'off' : 'on', trim: trimOffBy ? 'off' : 'on', engineOffBy, trimOffBy };
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T021] BEGIN — the limits, set by hand in the project file; a value that is no whole number above 0 is not used
// MODIFIED-BY [SCOPE 093 / T022] — rangedReadBudget (6 is Assumed; T037 confirms or corrects it)
export const DEFAULT_LIMITS = { trimLimit: 20_000, rangedReadBudget: 6 };

export function readLimits(root) {
  const project = readObject(join(root, PROJECT_FILE));
  return Object.fromEntries(Object.entries(DEFAULT_LIMITS).map(([name, value]) => [name, Number.isSafeInteger(project[name]) && project[name] > 0 ? project[name] : value]));
}
// [SCOPE 093 / T021] END

// [SCOPE 093 / T029] BEGIN — the clean restart, set by hand in the project file; a value that does not fit is not used
// restartLevel: percent of the window (50 is Assumed). restart: "auto" or "ask". contextWindow: tokens; not set, fill.mjs works it out.
export const DEFAULT_RESTART = { restartLevel: 50, restart: 'auto', contextWindow: null };

export function readRestartSettings(root) {
  const { restartLevel, restart, contextWindow } = readObject(join(root, PROJECT_FILE));
  return {
    restartLevel: Number.isFinite(restartLevel) && restartLevel >= 1 && restartLevel <= 100 ? restartLevel : DEFAULT_RESTART.restartLevel,
    // Anything set that is not "auto" asks first: a typing mistake must not restart a session.
    restart: restart === undefined || restart === 'auto' ? 'auto' : 'ask',
    contextWindow: Number.isSafeInteger(contextWindow) && contextWindow > 0 ? contextWindow : DEFAULT_RESTART.contextWindow,
  };
}
// [SCOPE 093 / T029] END

// [SCOPE 093 / T012] BEGIN — change one switch for the project or for one session, and log the change
export function setSwitch(root, { setting, value, scope, sessionId, env = process.env }) {
  if (!SWITCHES.includes(setting) || !['on', 'off'].includes(value)) throw new Error('unknown switch or value');
  if (scope === 'session') {
    if (!sessionId) throw new Error('a session switch needs a session id');
    const file = sessionFile(root, sessionId, env);
    writePrivate(file, JSON.stringify({ ...readObject(file), [setting]: value }) + '\n', env);
  } else if (scope === 'project') {
    const file = join(root, PROJECT_FILE);
    // A damaged file is the developer's to fix: overwriting it could lose the other switch.
    const current = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify({ engine: 'on', trim: 'on', ...current, [setting]: value }, null, 2) + '\n');
    renameSync(`${file}.tmp`, file);
  } else {
    throw new Error('unknown switch scope');
  }
  logRow(root, 'switch', { setting, scope, value }, { sessionId: scope === 'session' ? sessionId : undefined, env });
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — the session last started in this working tree, for "off --session" without an id
export function recordSession(root, sessionId, env = process.env) {
  writePrivate(join(treeDir(root, env), 'last-session.json'), JSON.stringify({ sessionId }) + '\n', env);
}

export function lastSession(root, env = process.env) {
  const id = readObject(join(treeDir(root, env), 'last-session.json')).sessionId;
  return typeof id === 'string' && id ? id : null;
}
// [SCOPE 093 / T012] END
