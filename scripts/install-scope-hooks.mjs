#!/usr/bin/env node
// SPEC-058 T030 — activate the scope check-out/check-in git-hook trap (FR-007) in a kit project.
//
// The kit ships `.husky/post-checkout` + `.husky/post-merge` (they call
// `scripts/wxkanban-scope-hook.mjs`), but git only runs them when `core.hooksPath` points at
// `.husky`. This writes thin shims into the repo's own hooks directory so they also run when
// no hooks path is configured. Rules (DECISIONS.md G4):
//   - core.hooksPath set → write nothing (husky, or the owner's own hooks dir, is in charge)
//   - a hook with that name already exists and is not ours → keep it, never overwrite
//   - never sets core.hooksPath
//   - opt out: `git config wxkanban.scopehooks false`
// Best-effort: never throws, the CLI always exits 0, so it cannot block install or upgrade.
//
// Usage: node scripts/install-scope-hooks.mjs [--root <project dir>]

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const SHIM_MARKER = 'wxkanban-scope-hook shim';
export const HOOK_NAMES = ['post-checkout', 'post-merge'];

// [SCOPE 058 / T030] BEGIN — Follow-up — ship the FR-007 git-hook trap (`.husky/post-che…
export function shimBody(name) { return ['#!/bin/sh', `# ${SHIM_MARKER} (SPEC-058 T030), written by the wxKanban kit.`, `# Runs the kit's .husky/${name} hook (scope claim sync), best-effort, never fails git.`, '# Opt out: git config wxkanban.scopehooks false, then delete this file.', `h="$(git rev-parse --show-toplevel)/.husky/${name}"`, '[ -f "$h" ] || exit 0', 'sh "$h" "$@" || true', 'exit 0', ''].join('\n'); }
// [SCOPE 058 / T030] END

// [SCOPE 058 / T030] BEGIN — Follow-up — ship the FR-007 git-hook trap (`.husky/post-che…
function git(root, args) { const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }); return { ok: r.status === 0, out: (r.stdout ?? '').trim() }; }
// [SCOPE 058 / T030] END

// [SCOPE 058 / T030] BEGIN — Follow-up — ship the FR-007 git-hook trap (`.husky/post-che…
export function installScopeHooks(root) {
  const result = { status: 'skipped', written: [], kept: [], reason: '' };
  try {
    const missing = HOOK_NAMES.filter((n) => !fs.existsSync(path.join(root, '.husky', n)));
    if (missing.length) { result.reason = `kit hooks not found (${missing.map((n) => `.husky/${n}`).join(', ')})`; return result; }
    if (!git(root, ['rev-parse', '--is-inside-work-tree']).ok) { result.reason = 'not a git repository'; return result; }
    if (git(root, ['config', '--get', 'wxkanban.scopehooks']).out.toLowerCase() === 'false') { result.reason = 'opted out (wxkanban.scopehooks=false)'; return result; }
    const hooksPath = git(root, ['config', '--get', 'core.hooksPath']).out;
    if (hooksPath) {
      result.status = 'hookspath';
      result.reason = /^\.husky(\/_)?\/?$/.test(hooksPath.replace(/\\/g, '/')) ? `core.hooksPath is ${hooksPath}; the .husky hooks already run` : `core.hooksPath is ${hooksPath}; add post-checkout/post-merge there to run .husky/<name>`;
      return result;
    }
    const rel = git(root, ['rev-parse', '--git-path', 'hooks']);
    if (!rel.ok || !rel.out) { result.reason = 'could not locate the git hooks directory'; return result; }
    const hooksDir = path.resolve(root, rel.out);
    fs.mkdirSync(hooksDir, { recursive: true });
    for (const name of HOOK_NAMES) {
      const target = path.join(hooksDir, name);
      if (fs.existsSync(target) && !fs.readFileSync(target, 'utf8').includes(SHIM_MARKER)) { result.kept.push(name); continue; }
      fs.writeFileSync(target, shimBody(name), { mode: 0o755 });
      fs.chmodSync(target, 0o755);
      result.written.push(name);
    }
    result.status = result.written.length ? 'installed' : 'kept';
    result.reason = result.kept.length ? `existing hook kept: ${result.kept.join(', ')}` : '';
  } catch (err) {
    result.status = 'skipped';
    result.reason = `error: ${err instanceof Error ? err.message : String(err)}`;
  }
  return result;
}
// [SCOPE 058 / T030] END

// [SCOPE 058 / T030] BEGIN — Follow-up — ship the FR-007 git-hook trap (`.husky/post-che…
export function describe(result) { const head = result.status === 'installed' ? `scope hooks installed (${result.written.join(', ')})` : result.status === 'hookspath' ? 'scope hooks: nothing to install' : result.status === 'kept' ? 'scope hooks not installed' : 'scope hooks skipped'; return result.reason ? `${head}: ${result.reason}` : head; }
// [SCOPE 058 / T030] END

// [SCOPE 058 / T030] BEGIN — Follow-up — ship the FR-007 git-hook trap (`.husky/post-che…
function main() {
  const i = process.argv.indexOf('--root');
  const root = path.resolve(i > -1 && process.argv[i + 1] ? process.argv[i + 1] : process.cwd());
  console.log(`[init] ${describe(installScopeHooks(root))}`);
}
// [SCOPE 058 / T030] END

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
