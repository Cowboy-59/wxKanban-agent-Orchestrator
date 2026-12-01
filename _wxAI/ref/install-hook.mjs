#!/usr/bin/env node
// Install the reference-first PreToolUse hook into a project's .claude/settings.json
// (SCOPE-162 / SPEC-162 FR-021, Amendment D).
//
//   node _wxAI/ref/install-hook.mjs              install or update (idempotent)
//   node _wxAI/ref/install-hook.mjs --check      report only; exit 1 when missing or stale
//   node _wxAI/ref/install-hook.mjs --uninstall  remove it, leaving every other hook alone
//   --root <dir>                                 another project (default: the current one)
//
// `_wxAI/impact/install-hook.mjs` (and so the Cockpit's Install Hook command) runs this beside the
// Change Impact and Ask Gate hooks. Only the entry whose command names _wxAI/ref/hook-ref-first.mjs
// is touched.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

// [SCOPE 162 / T028] BEGIN — Install, check or remove the reference-first hook entry (FR-021)
export const REF_HOOK_SCRIPT = '_wxAI/ref/hook-ref-first.mjs';
export const REF_HOOK_MATCHER = '^(Grep|Glob|Bash|mcp__wxkanban-ref__ref)$';
export const REF_STATE_IGNORE = '.wxai/ref-first.json';

export function refFirstEntry() {
  return {
    matcher: REF_HOOK_MATCHER,
    hooks: [{ type: 'command', command: `node "\${CLAUDE_PROJECT_DIR}/${REF_HOOK_SCRIPT}"`, timeout: 10, statusMessage: 'Checking reference first...' }],
  };
}

const ownsEntry = (entry) => (entry?.hooks ?? []).some((h) => typeof h?.command === 'string' && h.command.replace(/\\/g, '/').includes(REF_HOOK_SCRIPT));

function readSettings(file) {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, 'utf8');
  if (!text.trim()) return {};
  return JSON.parse(text); // a malformed settings file is the developer's to fix; never overwrite it
}

function writeSettings(file, settings) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n');
  renameSync(tmp, file);
}

/** 'current' | 'stale' | 'missing' */
export function refFirstStatus(settings) {
  const mine = (settings?.hooks?.PreToolUse ?? []).filter(ownsEntry);
  if (!mine.length) return 'missing';
  return mine.length === 1 && JSON.stringify(mine[0]) === JSON.stringify(refFirstEntry()) ? 'current' : 'stale';
}

export function withRefFirst(settings) {
  const next = { ...settings, hooks: { ...(settings.hooks ?? {}) } };
  next.hooks.PreToolUse = [...(next.hooks.PreToolUse ?? []).filter((e) => !ownsEntry(e)), refFirstEntry()];
  return next;
}

export function withoutRefFirst(settings) {
  if (!settings.hooks?.PreToolUse) return settings;
  const next = { ...settings, hooks: { ...settings.hooks } };
  const others = next.hooks.PreToolUse.filter((e) => !ownsEntry(e));
  if (others.length) next.hooks.PreToolUse = others;
  else delete next.hooks.PreToolUse;
  if (!Object.keys(next.hooks).length) delete next.hooks;
  return next;
}

/** Append the per-developer state file to .gitignore when it is not covered. Never rewrites a line. */
function ensureIgnored(root) {
  const file = join(root, '.gitignore');
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const have = new Set(text.split(/\r?\n/).map((l) => l.trim().replace(/^\*\*\//, '')));
  if (have.has(REF_STATE_IGNORE)) return false;
  const sep = text.length && !text.endsWith('\n') ? '\n' : '';
  writeFileSync(file, `${text}${sep}# wxKanban Project Reference — reference-first hook state (SCOPE-162)\n${REF_STATE_IGNORE}\n`);
  return true;
}

export function installRefFirst(root, { mode = 'install' } = {}) {
  const file = join(root, '.claude', 'settings.json');
  const settings = readSettings(file);
  const status = refFirstStatus(settings);
  if (mode === 'check') return { status, changed: false, file };
  if (mode === 'uninstall') {
    if (status === 'missing') return { status, changed: false, file };
    writeSettings(file, withoutRefFirst(settings));
    return { status: 'missing', changed: true, file };
  }
  const ignored = ensureIgnored(root);
  if (status === 'current') return { status, changed: ignored, file };
  writeSettings(file, withRefFirst(settings));
  return { status: 'current', changed: true, file };
}

function main(argv) {
  const i = argv.indexOf('--root');
  const root = resolve(i >= 0 && argv[i + 1] ? argv[i + 1] : process.cwd());
  const mode = argv.includes('--uninstall') ? 'uninstall' : argv.includes('--check') ? 'check' : 'install';
  let r;
  try {
    r = installRefFirst(root, { mode });
  } catch (e) {
    process.stderr.write(`Reference-first hook: could not read ${join(root, '.claude', 'settings.json')} (${e instanceof Error ? e.message : e}). Fix the file; nothing was changed.\n`);
    process.exit(2);
  }
  const verb = mode === 'check' ? `is ${r.status}` : r.changed ? (mode === 'uninstall' ? 'removed' : 'installed') : `already ${r.status}`;
  process.stdout.write(`Reference-first hook ${verb} (${r.file})\n`);
  process.exit(mode === 'check' && r.status !== 'current' ? 1 : 0);
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('_wxAI/ref/install-hook.mjs')) main(process.argv.slice(2));
// [SCOPE 162 / T028] END
