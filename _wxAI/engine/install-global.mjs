#!/usr/bin/env node
// Install the Context Engine into the developer's Claude profile, so that it works the same in every
// repo, with or without the kit (SCOPE-093 FR-027; plan P3). Same form as _wxAI/kit/install-rescue-tokens.mjs.
//
//   node _wxAI/engine/install-global.mjs              install or update (idempotent)
//   node _wxAI/engine/install-global.mjs --check      report only; exit 1 when missing or stale
//   node _wxAI/engine/install-global.mjs --uninstall  remove what this script added, and nothing else
//   --profile <dir>   the profile folder (default: CLAUDE_CONFIG_DIR, else ~/.claude; WXAI_HOME stands in for home)
//
// It writes three things: the engine files in <profile>/wxkanban/_wxAI/engine/, five hook entries in
// <profile>/settings.json, and the engine's agent definitions in <profile>/agents/. Only hooks whose
// command names that engine folder are touched. No permission rule is added. What the engine has saved
// (~/.wxai/engine) stays after an uninstall. In a repo that has the kit too, each hook acts once (once.mjs).

import { randomBytes } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ENGINE_HOOKS, engineEntry, syncAgents } from './install-hook.mjs';
import { globalEngineDir, profileDir } from './paths.mjs';
import { changedFiles, ENGINE_DIR, HASH_FILE } from './tamper.mjs';

// [SCOPE 093 / T033] BEGIN — the hook folder as it stands in a command; a path the shell would read differently is refused
function hookFolder(engine) {
  const folder = `${engine.replace(/\\/g, '/')}/hooks/`;
  if (/["$`\r\n]/.test(folder)) throw new Error('the profile path has a character that is not safe in a hook command; nothing was changed');
  return folder;
}
// [SCOPE 093 / T033] END

// [SCOPE 093 / T033] BEGIN — read the settings; anything this script could damage throws
function readSettings(file) {
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  let settings;
  try {
    settings = text.trim() ? JSON.parse(text) : {};
  } catch {
    throw new Error(`${file} is not valid JSON. Fix the file; nothing was changed.`);
  }
  const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!isObject(settings) || (settings.hooks !== undefined && (!isObject(settings.hooks) || !Object.values(settings.hooks).every(Array.isArray)))) {
    throw new Error(`${file} does not have the form of a Claude settings file. Fix the file; nothing was changed.`);
  }
  return { text, settings };
}
// [SCOPE 093 / T033] END

// [SCOPE 093 / T033] BEGIN — write the settings through a rename; a linked file stays a link, and mode and indent stay
function writeSettings(file, settings, text) {
  const target = existsSync(file) ? realpathSync(file) : file;
  const mode = existsSync(target) ? statSync(target).mode & 0o777 : 0o600;
  const indent = /^\{\r?\n([ \t]+)"/.exec(text)?.[1] ?? 2;
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(settings, null, indent)}${text && !text.endsWith('\n') ? '' : '\n'}`, { mode });
    chmodSync(tmp, mode);
    renameSync(tmp, target);
  } finally {
    rmSync(tmp, { force: true });
  }
}
// [SCOPE 093 / T033] END

// [SCOPE 093 / T033] BEGIN — the engine's own hooks out of the settings, one by one: an entry shared with another hook keeps that one
const isMine = (hook, folder) => typeof hook?.command === 'string' && hook.command.replace(/\\/g, '/').includes(folder);

export function withoutGlobalHooks(settings, folder) {
  if (!settings.hooks) return settings;
  let found = false;
  const hooks = {};
  for (const [event, entries] of Object.entries(settings.hooks)) {
    const kept = entries.flatMap((entry) => {
      if (!Array.isArray(entry?.hooks) || !entry.hooks.some((h) => isMine(h, folder))) return [entry];
      found = true;
      const others = entry.hooks.filter((h) => !isMine(h, folder));
      return others.length ? [{ ...entry, hooks: others }] : [];
    });
    if (kept.length || !entries.length) hooks[event] = kept;
  }
  if (!found) return settings;
  const next = { ...settings, hooks };
  if (!Object.keys(hooks).length) delete next.hooks;
  return next;
}

export function withGlobalHooks(settings, folder) {
  const next = withoutGlobalHooks(settings, folder);
  const hooks = { ...(next.hooks ?? {}) };
  for (const hook of ENGINE_HOOKS) hooks[hook.event] = [...(hooks[hook.event] ?? []), engineEntry(hook, folder)];
  return { ...next, hooks };
}
// [SCOPE 093 / T033] END

// [SCOPE 093 / T033] BEGIN — 'current' | 'stale' | 'missing', for the hook entries: each one there, once
function hooksStatus(settings, folder) {
  const all = Object.values(settings.hooks ?? {}).flat();
  const mine = all.flatMap((e) => (Array.isArray(e?.hooks) ? e.hooks : [])).filter((h) => isMine(h, folder)).length;
  if (!mine) return 'missing';
  const right = ENGINE_HOOKS.every((hook) => (settings.hooks[hook.event] ?? []).some((e) => JSON.stringify(e) === JSON.stringify(engineEntry(hook, folder))));
  return right && mine === ENGINE_HOOKS.length ? 'current' : 'stale';
}
// [SCOPE 093 / T033] END

// [SCOPE 093 / T033] BEGIN — the same for the engine files: unchanged, and the ones this copy has
function filesStatus(engine) {
  if (!existsSync(engine)) return 'missing';
  if (changedFiles(engine).length) return 'stale';
  const list = (dir) => JSON.stringify(JSON.parse(readFileSync(join(dir, HASH_FILE), 'utf8')).files);
  return list(engine) === list(ENGINE_DIR) ? 'current' : 'stale';
}
// [SCOPE 093 / T033] END

// [SCOPE 093 / T033] BEGIN — put the engine files in place as a whole: a hook that starts meanwhile finds the old set or the new one
// MODIFIED-BY [SCOPE 093 / T040] — or, between the two renames below, no set at all. Node then ends with exit 1, which Claude Code
// does not block on (only exit 2 does): that one hook is skipped. Replacing file by file would close the gap but could load a mix of
// old and new files; a folder cannot be swapped in one step on every system.
function copyEngine(engine) {
  const mark = randomBytes(4).toString('hex');
  const fresh = `${engine}.new-${mark}`;
  const old = `${engine}.old-${mark}`;
  mkdirSync(dirname(engine), { recursive: true });
  try {
    cpSync(ENGINE_DIR, fresh, { recursive: true });
    if (existsSync(engine)) renameSync(engine, old);
    try {
      renameSync(fresh, engine);
    } catch (e) {
      if (existsSync(old)) renameSync(old, engine);
      throw e;
    }
  } finally {
    rmSync(fresh, { recursive: true, force: true });
    if (existsSync(engine)) rmSync(old, { recursive: true, force: true });
  }
}
// [SCOPE 093 / T033] END

// [SCOPE 093 / T033] BEGIN — remove the engine files, and the folders made for them when nothing else is in them
function removeEngine(engine) {
  rmSync(engine, { recursive: true, force: true });
  for (const dir of [dirname(engine), dirname(dirname(engine))]) if (existsSync(dir) && !readdirSync(dir).length) rmdirSync(dir);
}
// [SCOPE 093 / T033] END

// [SCOPE 093 / T033] BEGIN — install, check or remove; files go in before the hooks that name them, and out after
export function installGlobal({ mode = 'install', profile = null, env = process.env } = {}) {
  const base = resolve(profile || profileDir(env));
  const engine = globalEngineDir(base);
  const folder = hookFolder(engine);
  const file = join(base, 'settings.json');
  const agents = join(base, 'agents');
  const { text, settings } = readSettings(file);
  const hooks = hooksStatus(settings, folder);
  const files = filesStatus(engine);
  if (mode === 'check') return { hooks, files, changed: false, file, engine };

  if (mode === 'uninstall') {
    if (hooks !== 'missing') writeSettings(file, withoutGlobalHooks(settings, folder), text);
    const removed = syncAgents(agents, mode);
    if (files !== 'missing') removeEngine(engine);
    return { hooks: 'missing', files: 'missing', changed: removed || hooks !== 'missing' || files !== 'missing', file, engine };
  }

  const wrong = changedFiles();
  if (wrong.length) throw new Error(`${wrong.length} engine file(s) here differ from the kit release (${wrong.slice(0, 3).join(', ')}). Reinstall the kit first; nothing was changed.`);
  if (files !== 'current') copyEngine(engine);
  const added = syncAgents(agents, mode, `node "${engine.replace(/\\/g, '/')}/cli.mjs"`);
  if (hooks !== 'current') writeSettings(file, withGlobalHooks(settings, folder), text);
  return { hooks: 'current', files: 'current', changed: added || hooks !== 'current' || files !== 'current', file, engine };
}
// [SCOPE 093 / T033] END

// [SCOPE 093 / T033] BEGIN — command line
function main(argv) {
  const usage = 'usage: node _wxAI/engine/install-global.mjs [--check | --uninstall] [--profile <dir>]\n';
  const mode = argv.includes('--uninstall') ? 'uninstall' : argv.includes('--check') ? 'check' : 'install';
  const i = argv.indexOf('--profile');
  const profile = i >= 0 ? argv[i + 1] : null;
  const others = argv.filter((a, n) => !['--check', '--uninstall', '--profile'].includes(a) && !(i >= 0 && n === i + 1));
  // A mistyped option must not end in a write to the real profile.
  if (others.length || (i >= 0 && (!profile || profile.startsWith('--')))) {
    process.stderr.write(usage);
    return 2;
  }
  let r;
  try {
    r = installGlobal({ mode, profile });
  } catch (e) {
    process.stderr.write(`Context engine, global install: ${e instanceof Error ? e.message : e}\n`);
    return 2;
  }
  const verb = mode === 'check' ? 'checked' : mode === 'uninstall' ? (r.changed ? 'removed' : 'nothing to remove') : r.changed ? 'installed' : 'already installed';
  process.stdout.write(`Context engine, global install: ${verb}\n  hooks (${r.file}): ${r.hooks}\n  files (${r.engine}): ${r.files}\n`);
  if (mode === 'install' && r.changed) process.stdout.write('To undo: node _wxAI/engine/install-global.mjs --uninstall\n');
  return mode === 'check' && (r.hooks !== 'current' || r.files !== 'current') ? 1 : 0;
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('_wxAI/engine/install-global.mjs')) process.exitCode = main(process.argv.slice(2));
// [SCOPE 093 / T033] END
