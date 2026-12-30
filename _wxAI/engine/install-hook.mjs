#!/usr/bin/env node
// Register the Context Engine hooks in a project's .claude/settings.json (SCOPE-093 FR-015; plan P3).
//
//   node _wxAI/engine/install-hook.mjs              install or update (idempotent)
//   node _wxAI/engine/install-hook.mjs --check      report only; exit 1 when missing or stale
//   node _wxAI/engine/install-hook.mjs --uninstall  remove them, leaving every other hook alone
//   --root <dir>                                    another project (default: the current one)
//
// Only hooks whose command names _wxAI/engine/hooks/ are touched. They go after the existing ones.
// The agent definitions in agents/ go to .claude/agents/ the same way (FR-021).
// One event name Claude Code does not know can disable every hook in the file: all five below were
// proven by the spike on Claude Code 2.1.358.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// [SCOPE 093 / T012] BEGIN — the entries the engine owns, and the per-developer files git must ignore
export const HOOKS_REL = '_wxAI/engine/hooks/';
export const ENGINE_HOOKS = [
  { event: 'SessionStart', file: 'session-start.mjs', timeout: 10 },
  { event: 'PreCompact', file: 'pre-compact.mjs', timeout: 5 },
  { event: 'PostToolUse', matcher: '^(Read|Bash|Grep)$', file: 'post-tool.mjs', timeout: 10 },
  { event: 'PreToolUse', matcher: '^(Read|Edit|Write)$', file: 'pre-read.mjs', timeout: 10 },
  { event: 'Stop', file: 'stop.mjs', timeout: 10 },
];
export const IGNORED_STATE = ['.claude/resume/', '.wxai/engine-hooks.json'];
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — one settings entry
// MODIFIED-BY [SCOPE 093 / T033] — the folder of the hook files can be another one (install-global.mjs)
export function engineEntry({ matcher, file, timeout }, folder = `\${CLAUDE_PROJECT_DIR}/${HOOKS_REL}`) {
  const hooks = [{ type: 'command', command: `node "${folder}${file}"`, timeout }];
  return matcher ? { matcher, hooks } : { hooks };
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — does a hook run a script under this path
// MODIFIED-BY [SCOPE 093 / T040] — looks at one hook, not at a whole entry
function runs(hook, path) {
  return typeof hook?.command === 'string' && hook.command.replace(/\\/g, '/').includes(path);
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T033] BEGIN — a project's own hook; one from the global install is not (the home folder can be a project too)
// MODIFIED-BY [SCOPE 093 / T040] — by hook: a developer's hook can share an entry with an engine hook
const hooksOf = (entry) => (Array.isArray(entry?.hooks) ? entry.hooks : []);
const isGlobal = (hook) => runs(hook, `wxkanban/${HOOKS_REL}`);
const isOwn = (hook) => runs(hook, HOOKS_REL) && !isGlobal(hook);
// [SCOPE 093 / T033] END

// [SCOPE 093 / T012] BEGIN — 'current' | 'stale' | 'missing'; an engine entry before another kit hook is stale
// MODIFIED-BY [SCOPE 093 / T033] — entries of a global install do not count
// MODIFIED-BY [SCOPE 093 / T040] — counts hooks
export function engineHookStatus(settings) {
  const hooks = settings?.hooks ?? {};
  const mine = Object.values(hooks).flat().flatMap(hooksOf).filter(isOwn);
  if (!mine.length) return 'missing';
  if (mine.length !== ENGINE_HOOKS.length) return 'stale';
  for (const hook of ENGINE_HOOKS) {
    const entries = hooks[hook.event] ?? [];
    const at = entries.findIndex((e) => JSON.stringify(e) === JSON.stringify(engineEntry(hook)));
    if (at < 0 || entries.slice(at + 1).flatMap(hooksOf).some((h) => runs(h, '_wxAI/') && !isGlobal(h))) return 'stale';
  }
  return 'current';
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — settings without the engine entries, and with them after all others
// MODIFIED-BY [SCOPE 093 / T033] — entries of a global install stay
// MODIFIED-BY [SCOPE 093 / T040] — only the engine's hooks go; an entry shared with another hook keeps that one
export function withoutEngineHooks(settings) {
  if (!settings.hooks) return settings;
  const withoutOwn = (entry) => {
    if (!hooksOf(entry).some(isOwn)) return [entry];
    const kept = entry.hooks.filter((h) => !isOwn(h));
    return kept.length ? [{ ...entry, hooks: kept }] : [];
  };
  const hooks = {};
  for (const [event, entries] of Object.entries(settings.hooks)) {
    const others = Array.isArray(entries) ? entries.flatMap(withoutOwn) : entries;
    if (!Array.isArray(entries) || others.length) hooks[event] = others;
  }
  const next = { ...settings, hooks };
  if (!Object.keys(hooks).length) delete next.hooks;
  return next;
}

export function withEngineHooks(settings) {
  const next = withoutEngineHooks(settings);
  const hooks = { ...(next.hooks ?? {}) };
  for (const hook of ENGINE_HOOKS) hooks[hook.event] = [...(hooks[hook.event] ?? []), engineEntry(hook)];
  return { ...next, hooks };
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — add what .gitignore lacks; never rewrites a line
function ensureIgnored(root) {
  const file = join(root, '.gitignore');
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const have = new Set(text.split(/\r?\n/).map((l) => l.trim().replace(/^\*\*\//, '')));
  const missing = IGNORED_STATE.filter((p) => !have.has(p));
  if (!missing.length) return false;
  const sep = text.length && !text.endsWith('\n') ? '\n' : '';
  writeFileSync(file, `${text}${sep}# wxKanban Context Engine: per-developer state (SCOPE-093)\n${missing.join('\n')}\n`);
  return true;
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T017] BEGIN — the engine's agent definitions in .claude/agents; a file the developer wrote is never touched
const AGENT_SIGN = '<!-- From _wxAI/engine/agents/;';

// MODIFIED-BY [SCOPE 093 / T033] — takes the agents folder, and may name the command line of a global install
export function syncAgents(folder, mode, cli = null) {
  const from = join(dirname(fileURLToPath(import.meta.url)), 'agents');
  let changed = false;
  for (const name of readdirSync(from).filter((n) => n.endsWith('.md'))) {
    const shipped = readFileSync(join(from, name), 'utf8');
    const text = cli ? shipped.replaceAll('node _wxAI/engine/cli.mjs', () => cli) : shipped;
    const file = join(folder, name);
    const now = existsSync(file) ? readFileSync(file, 'utf8') : null;
    if (now !== null && !now.includes(AGENT_SIGN)) continue;
    if (mode === 'uninstall') {
      if (now === null) continue;
      rmSync(file);
    } else {
      if (now?.replace(/\r\n/g, '\n') === text.replace(/\r\n/g, '\n')) continue;
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
    changed = true;
  }
  return changed;
}
// [SCOPE 093 / T017] END

// [SCOPE 093 / T012] BEGIN — install, check or remove; a malformed settings file throws and is left as it is
// MODIFIED-BY [SCOPE 093 / T017] — agent definitions installed and removed with the hooks
export function installEngineHooks(root, { mode = 'install' } = {}) {
  const file = join(root, '.claude', 'settings.json');
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const settings = text.trim() ? JSON.parse(text) : {};
  const status = engineHookStatus(settings);
  const save = (next) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify(next, null, 2) + '\n');
    renameSync(`${file}.tmp`, file);
  };
  if (mode === 'check') return { status, changed: false, file };
  if (mode === 'uninstall') {
    const removed = syncAgents(join(root, '.claude', 'agents'), mode);
    if (status === 'missing') return { status, changed: removed, file };
    save(withoutEngineHooks(settings));
    return { status: 'missing', changed: true, file };
  }
  const added = [ensureIgnored(root), syncAgents(join(root, '.claude', 'agents'), mode)].some(Boolean);
  if (status === 'current') return { status, changed: added, file };
  save(withEngineHooks(settings));
  return { status: 'current', changed: true, file };
}
// [SCOPE 093 / T012] END

// [SCOPE 093 / T012] BEGIN — command line
function main(argv) {
  const i = argv.indexOf('--root');
  const root = resolve(i >= 0 && argv[i + 1] ? argv[i + 1] : process.cwd());
  const mode = argv.includes('--uninstall') ? 'uninstall' : argv.includes('--check') ? 'check' : 'install';
  let r;
  try {
    r = installEngineHooks(root, { mode });
  } catch (e) {
    process.stderr.write(`Context engine hooks: could not update ${join(root, '.claude', 'settings.json')} (${e instanceof Error ? e.message : e}). Fix the file and run this again.\n`);
    process.exit(2);
  }
  const verb = mode === 'check' ? `are ${r.status}` : r.changed ? (mode === 'uninstall' ? 'removed' : 'installed') : `already ${r.status}`;
  process.stdout.write(`Context engine hooks ${verb} (${r.file})\n`);
  process.exit(mode === 'check' && r.status !== 'current' ? 1 : 0);
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('_wxAI/engine/install-hook.mjs')) main(process.argv.slice(2));
// [SCOPE 093 / T012] END
