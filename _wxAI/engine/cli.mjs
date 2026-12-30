#!/usr/bin/env node
// Context Engine command line (SCOPE-093 FR-015).
//
//   node _wxAI/engine/cli.mjs off                  engine off for this project
//   node _wxAI/engine/cli.mjs off --session [id]   engine off for one session (default: the current one)
//   node _wxAI/engine/cli.mjs off --trim           trim alone off; with --session, for one session
//   node _wxAI/engine/cli.mjs on [same options]    back on
//   node _wxAI/engine/cli.mjs status               is the engine on for this session, and its context, trimmed outputs, areas
//   node _wxAI/engine/cli.mjs status --json        the same as data (shape: status.mjs); --session <id> for another session
//   node _wxAI/engine/cli.mjs weekly [--json]      the last 7 days: tokens trimmed, restores, compactions, engine on against off
//   node _wxAI/engine/cli.mjs wipe               remove this project's saved originals
//   node _wxAI/engine/cli.mjs rebuild-hashes       rebuild hashes.json after an engine edit (kit source repo only)
//   node _wxAI/engine/cli.mjs state [options]      show the state file, or record facts in it
//   node _wxAI/engine/cli.mjs brief [options]      build a helper's brief
//   node _wxAI/engine/cli.mjs build-digest <scope> build the digest of a scope's spec, plan and data model
//   node _wxAI/engine/cli.mjs build-digest --area <name>|all   build area digests from the area map
//   node _wxAI/engine/cli.mjs build-map            build the area map; the owner approves it in the decision ledger
//   node _wxAI/engine/cli.mjs build-map --rule <area>=<path>   the same, and put a rule file on an area
//   node _wxAI/engine/cli.mjs report <path>     save a helper's full detail, print its bounded report
//   --root <dir>                               another project (default: the current one)

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildAreaDigest } from './area-digest.mjs';
import { approvedMap, MAP_FILE, readMap, writeMap } from './area-map.mjs';
import { buildBrief, saveReport } from './brief.mjs';
import { logRow } from './log.mjs';
import { foldersWithoutRepo, wipeOriginals } from './originals.mjs';
import { projectRoot } from './paths.mjs';
import { buildScopeDigest } from './scope-digest.mjs';
import { lastSession, readSwitches, setSwitch } from './settings.mjs';
import { damagedNotice, recordState, restoredText } from './state.mjs';
import { buildStatus, statusLines } from './status.mjs';
import { rebuildHashes } from './tamper.mjs';
import { weeklyFigure, weeklyLines } from './weekly.mjs';

// [SCOPE 093 / T012] BEGIN — read an option's value; null when absent, '' when given without one
function option(argv, name) {
  const i = argv.indexOf(name);
  if (i < 0) return null;
  return argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : '';
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — cli on|off
function switchCommand(value, argv, root, env) {
  const setting = argv.includes('--trim') ? 'trim' : 'engine';
  const asked = option(argv, '--session');
  const scope = asked === null ? 'project' : 'session';
  const sessionId = scope === 'session' ? asked || env.CLAUDE_CODE_SESSION_ID || lastSession(root, env) : undefined;
  if (scope === 'session' && !sessionId) throw new Error('no session found for this folder; give its id: --session <id>');
  setSwitch(root, { setting, value, scope, sessionId, env });
  const now = readSwitches(root, { sessionId, env });
  const what = `Context engine${setting === 'trim' ? ' trim' : ''}`;
  const where = scope === 'project' ? 'this project' : `session ${sessionId}`;
  const by = now[`${setting}OffBy`];
  const why = by === 'tamper' ? 'engine files differ from the kit release' : by === 'probe' ? 'this Claude Code version cannot replace a tool result' : `the ${by} switch is off`;
  const still = value === 'on' && by ? ` It stays off: ${why}.` : '';
  return `${what} is set to ${value} for ${where}.${still}`;
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T015] BEGIN — read "--name value" pairs; a repeated option collects its values; null when one is unknown or empty
function pairs(argv, known) {
  const found = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!known.includes(argv[i]) || argv[i + 1] === undefined) return null;
    (found[argv[i]] ??= []).push(argv[i + 1]);
  }
  return found;
}
// [SCOPE 093 / T015] END

// [SCOPE 093 / T015] BEGIN — cli state: show the state, or record facts in it
const STATE_FIELDS = { '--work': 'work', '--next': 'nextStep', '--done': 'done', '--decision': 'decisions', '--failed': 'failed', '--area': 'areas' };

// MODIFIED-BY [SCOPE 093 / T040] — says it once when the file was damaged
function stateCommand(argv, root, env) {
  const said = (text) => [damagedNotice(root, env), text].filter(Boolean).join('\n');
  const clear = argv.includes('--clear');
  const given = pairs(argv.filter((a) => a !== '--clear'), [...Object.keys(STATE_FIELDS), '--root']);
  if (!given) return null;
  const changes = {};
  for (const [name, field] of Object.entries(STATE_FIELDS)) if (given[name]) changes[field] = ['work', 'nextStep'].includes(field) ? given[name].at(-1) : given[name];
  if (!clear && !Object.keys(changes).length) return said(restoredText(root, env) ?? 'Context engine: the state file is empty.');
  recordState(root, changes, { clear, env });
  return said('Context engine: state file written.');
}
// [SCOPE 093 / T015] END

// [SCOPE 093 / T017] BEGIN — cli brief: agent, model and prompt for one helper; cli report: save the detail, print the bounded report
async function briefCommand(argv, root, env) {
  // MODIFIED-BY [SCOPE 093 / T018] — --scope builds the digest and puts its path in the brief
  // MODIFIED-BY [SCOPE 093 / T027] — the scope also names its areas
  const given = pairs(argv, ['--kind', '--task', '--area', '--from', '--scope', '--digest', '--known', '--ruled-out', '--tier', '--root']);
  if (!given) return null;
  const one = (name) => given[name]?.at(-1) ?? null;
  const digest = given['--scope'] ? buildScopeDigest(root, one('--scope'), env).file : one('--digest');
  const b = await buildBrief(root, { kind: one('--kind'), task: one('--task'), areas: given['--area'], from: given['--from'], scope: one('--scope'), digest, known: given['--known'], ruledOut: given['--ruled-out'], tier: one('--tier') }, env);
  return `Agent: ${b.agent}\nModel: ${b.model ?? "the agent file's own"} (${b.tier} tier)\nPrompt, to pass on word for word:\n\n${b.prompt}`;
}

function reportCommand(argv, root, env) {
  if (!argv[0] || argv[0].startsWith('--')) return null;
  return saveReport(root, resolve(argv[0]), readFileSync(0, 'utf8'), env);
}
// [SCOPE 093 / T017] END

// [SCOPE 093 / T024] BEGIN — cli build-map: write the area map and say what makes it take effect
// MODIFIED-BY [SCOPE 093 / T028] — --rule <area>=<path> puts a rule on an area; the rules are listed for the owner
async function mapCommand(argv, root) {
  const given = pairs(argv, ['--rule', '--root']);
  const moves = (given?.['--rule'] ?? []).map((r) => /^([^=]+)=(.+)$/.exec(r)).map((m) => m && { area: m[1], rule: m[2] });
  if (!given || moves.includes(null)) return null;
  const map = writeMap(root, moves);
  const approved = await approvedMap(root);
  return [
    `Context engine: area map ${map.changed ? 'written' : 'is up to date'}: ${MAP_FILE}, ${map.areas.length} areas, ${map.outside.length} source folders outside every area.`,
    ...map.areas.map((a) => `- ${a.name}: ${a.folders.join(', ')}${a.rules.length ? `; rules: ${a.rules.join(', ')}` : ''}`),
    `Fingerprint: ${map.fingerprint}`,
    approved ? 'Approved by the owner: areas load.' : `Not approved: no area loads until the decision ledger has an entry approved by "owner" whose decision names ${MAP_FILE} and this fingerprint.`,
  ].join('\n');
}
// [SCOPE 093 / T024] END

// [SCOPE 093 / T026] BEGIN — cli build-digest --area <name>|all, from the map as it stands, approved or not
function areaDigestCommand(argv, root, env) {
  const given = pairs(argv, ['--area', '--root']);
  if (!given) return null;
  const map = readMap(root);
  if (!map) throw new Error('there is no area map here; build it first: build-map');
  const asked = given['--area'].includes('all') ? map.areas.map((a) => a.name) : given['--area'];
  return asked.map((name) => {
    const d = buildAreaDigest(root, map, name, env);
    return `Context engine: area digest ${d.built ? 'built' : 'is up to date'}: ${d.file}`;
  }).join('\n');
}
// [SCOPE 093 / T026] END

// [SCOPE 093 / T018] BEGIN — cli build-digest <scope>
// MODIFIED-BY [SCOPE 093 / T026] — --area gives area digests
function digestCommand(argv, root, env) {
  if (argv.includes('--area')) return areaDigestCommand(argv, root, env);
  if (!argv[0] || argv[0].startsWith('--') || !pairs(argv.slice(1), ['--root'])) return null;
  const d = buildScopeDigest(root, argv[0], env);
  return `Context engine: scope digest ${d.built ? 'built' : 'is up to date'}: ${d.file}`;
}
// [SCOPE 093 / T018] END

// [SCOPE 093 / T019] BEGIN — cli status: is the engine on for this session? rescue-tokens reads the first line (CLAUDE.md names it)
// MODIFIED-BY [SCOPE 093 / T031] — with the engine on, the session's status below it; --json gives the shape in status.mjs
function statusCommand(argv, root, env) {
  const json = argv.includes('--json');
  const given = pairs(argv.filter((a) => a !== '--json'), ['--session', '--root']);
  if (!given) return null;
  const sessionId = given['--session']?.at(-1) || env.CLAUDE_CODE_SESSION_ID || lastSession(root, env) || undefined;
  if (json) {
    if (!sessionId) throw new Error('no session found for this folder; give its id: --session <id>');
    return JSON.stringify(buildStatus(root, sessionId, { env }), null, 2);
  }
  const now = readSwitches(root, { sessionId, env });
  if (now.engine !== 'on') return `Context engine: off (${now.engineOffBy} switch)`;
  const head = ['Context engine: on', 'It handles context pressure in this session.'];
  return [...head, ...(sessionId ? statusLines(buildStatus(root, sessionId, { env })) : ['No session has started here yet.'])].join('\n');
}
// [SCOPE 093 / T019] END

// [SCOPE 093 / T032] BEGIN — cli weekly: this developer's week in this project, engine on against off
async function weeklyCommand(argv, root, env) {
  if (!pairs(argv.filter((a) => a !== '--json'), ['--root'])) return null;
  const week = await weeklyFigure(root, { env });
  return argv.includes('--json') ? JSON.stringify(week, null, 2) : weeklyLines(week).join('\n');
}
// [SCOPE 093 / T032] END

// [SCOPE 093 / T020] BEGIN — cli wipe: remove this project's saved originals, list folders of repos that are gone
function wipeCommand(argv, root, env) {
  if (!pairs(argv, ['--root'])) return null;
  const files = wipeOriginals(root, env);
  if (files) logRow(root, 'originals', { removed: 'wipe', files }, { env });
  const gone = foldersWithoutRepo(env);
  return [
    `Context engine: ${files} saved original(s) of this project removed (all its sessions and worktrees).`,
    ...(gone.length ? ['Folders of repos that no longer exist (not removed; delete them yourself if you agree):', ...gone] : []),
  ].join('\n');
}
// [SCOPE 093 / T020] END

// [SCOPE 093 / T017] BEGIN — commands that read their own options; null means wrong usage
// MODIFIED-BY [SCOPE 093 / T018] — build-digest
// MODIFIED-BY [SCOPE 093 / T019] — status
// MODIFIED-BY [SCOPE 093 / T020] — wipe
// MODIFIED-BY [SCOPE 093 / T024] — build-map
// MODIFIED-BY [SCOPE 093 / T032] — weekly
const OWN_OPTIONS = { 'build-map': mapCommand, weekly: weeklyCommand, wipe: wipeCommand, state: stateCommand, status: statusCommand, brief: briefCommand, report: reportCommand, 'build-digest': digestCommand };

async function runOwn(argv, root, env) {
  try {
    const text = await OWN_OPTIONS[argv[0]](argv.slice(1), root, env);
    return text === null ? { code: 2, text: USAGE } : { code: 0, text };
  } catch (e) {
    return { code: 1, text: `Context engine: ${e instanceof Error ? e.message : e}` };
  }
}
// [SCOPE 093 / T017] END

// [SCOPE 093 / T012] BEGIN — command table and entry
// MODIFIED-BY [SCOPE 093 / T015] — state command
// MODIFIED-BY [SCOPE 093 / T017] — brief and report commands; the entry waits for the result
// MODIFIED-BY [SCOPE 093 / T019] — status command
// MODIFIED-BY [SCOPE 093 / T020] — wipe command
// MODIFIED-BY [SCOPE 093 / T024] — build-map command
// MODIFIED-BY [SCOPE 093 / T026] — area digests
// MODIFIED-BY [SCOPE 093 / T031] — status --json, --session
// MODIFIED-BY [SCOPE 093 / T032] — weekly
// MODIFIED-BY [SCOPE 093 / T028] — build-map --rule
const USAGE = `usage: node _wxAI/engine/cli.mjs on|off [--trim] [--session [id]] [--root <dir>]
       node _wxAI/engine/cli.mjs status [--json] [--session <id>] [--root <dir>]
       node _wxAI/engine/cli.mjs weekly [--json] [--root <dir>]
       node _wxAI/engine/cli.mjs wipe [--root <dir>]
       node _wxAI/engine/cli.mjs rebuild-hashes [--root <dir>]
       node _wxAI/engine/cli.mjs state [--clear] [--work <scope>] [--done <task>] [--next <step>] [--decision <note>] [--failed <note>] [--area <name>]
       node _wxAI/engine/cli.mjs brief --kind search|code --task <text> [--area <name>] [--from <path>] [--scope <spec number> | --digest <path>] [--known <note>] [--ruled-out <note>] [--tier easy|moderate|heavy]
       node _wxAI/engine/cli.mjs build-digest <spec number or folder> [--root <dir>]
       node _wxAI/engine/cli.mjs build-digest --area <name>|all [--root <dir>]
       node _wxAI/engine/cli.mjs build-map [--rule <area>=<path>] [--root <dir>]
       node _wxAI/engine/cli.mjs report <path>   (the full text on standard input)`;

export function runCli(argv, env = process.env) {
  const root = projectRoot(option(argv, '--root') || process.cwd());
  if (Object.hasOwn(OWN_OPTIONS, argv[0] ?? '')) return runOwn(argv, root, env);
  const known = ['--trim', '--session', '--root'];
  if (argv.some((a) => a.startsWith('--') && !known.includes(a))) return { code: 2, text: USAGE };
  try {
    if (argv[0] === 'on' || argv[0] === 'off') return { code: 0, text: switchCommand(argv[0], argv, root, env) };
    if (argv[0] === 'rebuild-hashes') return { code: 0, text: `Context engine: hash list rebuilt, ${rebuildHashes(root)} files.` };
  } catch (e) {
    return { code: 1, text: `Context engine: ${e instanceof Error ? e.message : e}` };
  }
  return { code: 2, text: USAGE };
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('_wxAI/engine/cli.mjs')) {
  const r = await runCli(process.argv.slice(2));
  (r.code ? process.stderr : process.stdout).write(`${r.text}\n`);
  process.exitCode = r.code;
}
// [SCOPE 093 / T012] END
