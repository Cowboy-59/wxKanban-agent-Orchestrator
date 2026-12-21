#!/usr/bin/env node
// [SCOPE 155 / T002] BEGIN — install the session-feed Stop hook (FR-002, SCOPE-132 Amendment G piece A)
// MODIFIED-BY: [SCOPE 165 / T022] — the push guard's matcher covers Bash, Monitor and PowerShell; session-push-match.mjs is a required script
// MODIFIED-BY: [SCOPE 165 / T030] — a hook script missing from _wxAI/remote ends the run with exit 1 (install and --check), its warning kept (DQ-33)
// MODIFIED-BY: [SCOPE 165 / T017] — also installs the Room Session Line hooks: the Session Inbox Stop hook, the UserPromptSubmit claim hook and the PreToolUse (Bash) push guard (FR-003, FR-005, FR-006, FR-010)
// MODIFIED-BY: [SCOPE 165 / T038] — also adds the session pre-push block (session-prepush.mjs) to the git pre-push hook; see installPrePush
//
//   node _wxAI/remote/install.mjs              install or update (idempotent)
//   node _wxAI/remote/install.mjs --check      report only; exit 1 when missing or stale
//   (install and --check also exit 1 when a hook script is missing from _wxAI/remote)
//   node _wxAI/remote/install.mjs --uninstall  remove it, leaving every other hook alone
//   --root <dir>                               another project (default: the current one)
//
// One entry, Stop, running session-feed-hook.mjs. Mirrors _wxAI/routing/install.mjs's merge-by-
// "owns"-marker pattern so re-running is always safe and every other hook stays untouched.
// Same trap as that installer: one hook event name the CLI build does not know silently disables
// EVERY hook in the file, so only the already-registered event names are ever used here.

import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const settingsFile = (root) => join(root, '.claude', 'settings.json');
export const OWN_MARK = '_wxAI/remote/session-feed-hook.mjs';
const CMD = 'node "${CLAUDE_PROJECT_DIR}/_wxAI/remote/session-feed-hook.mjs"';

// [SCOPE 165 / T017] The Room Session Line's hooks, owned by this installer the same way.
export const OWN_MARKS = [
  OWN_MARK,
  '_wxAI/remote/session-inbox-hook.mjs',
  '_wxAI/remote/session-claim-hook.mjs',
  '_wxAI/remote/session-push-guard.mjs',
];
const cmd = (script) => 'node "${CLAUDE_PROJECT_DIR}/_wxAI/remote/' + script + '"';

export function feedEntries() {
  return {
    Stop: [
      { hooks: [{ type: 'command', command: CMD, timeout: 5 }] },
      { hooks: [{ type: 'command', command: cmd('session-inbox-hook.mjs'), timeout: 10 }] },
    ],
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: cmd('session-claim-hook.mjs'), timeout: 5 }] }],
    // Every tool that takes a shell command line: a push run through Monitor or PowerShell is refused the same way.
    PreToolUse: [{ matcher: 'Bash|Monitor|PowerShell', hooks: [{ type: 'command', command: cmd('session-push-guard.mjs'), timeout: 5 }] }],
  };
}

const owns = (e) =>
  (e?.hooks ?? []).some((h) => typeof h?.command === 'string' && OWN_MARKS.some((m) => h.command.replace(/\\/g, '/').includes(m)));

function read(file) {
  if (!existsSync(file)) return {};
  const t = readFileSync(file, 'utf8');
  return t.trim() ? JSON.parse(t) : {}; // malformed settings are the developer's to fix; never overwrite
}

function write(file, settings) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n');
  renameSync(tmp, file);
}

/** 'current' | 'stale' | 'missing' */
export function feedStatus(settings) {
  let found = 0;
  let current = true;
  for (const [event, want] of Object.entries(feedEntries())) {
    const mine = (settings?.hooks?.[event] ?? []).filter(owns);
    found += mine.length;
    if (mine.length !== want.length || want.some((e, i) => JSON.stringify(mine[i]) !== JSON.stringify(e))) current = false;
  }
  if (!found) return 'missing';
  return current ? 'current' : 'stale';
}

export function withFeed(settings) {
  const next = { ...settings, hooks: { ...(settings.hooks ?? {}) } };
  for (const [event, entries] of Object.entries(feedEntries())) {
    next.hooks[event] = [...(next.hooks[event] ?? []).filter((e) => !owns(e)), ...entries];
  }
  return next;
}

export function withoutFeed(settings) {
  if (!settings.hooks) return settings;
  const next = { ...settings, hooks: { ...settings.hooks } };
  for (const event of Object.keys(feedEntries())) {
    if (!next.hooks[event]) continue;
    const others = next.hooks[event].filter((e) => !owns(e));
    if (others.length) next.hooks[event] = others; else delete next.hooks[event];
  }
  if (!Object.keys(next.hooks).length) delete next.hooks;
  return next;
}

export function installFeed(root, { mode = 'install' } = {}) {
  const file = settingsFile(root);
  const settings = read(file);
  const status = feedStatus(settings);
  const missingScripts = ['session-feed-hook.mjs', 'session-feed-worker.mjs', 'session-inbox-lib.mjs', 'session-inbox-hook.mjs', 'session-claim-hook.mjs', 'session-push-guard.mjs', 'session-push-match.mjs', 'session-inbox-watch.mjs'].filter((s) => !existsSync(join(root, '_wxAI', 'remote', s)));
  if (mode === 'check') return { status, changed: false, file, missingScripts };
  if (mode === 'uninstall') {
    if (status === 'missing') return { status, changed: false, file, missingScripts };
    write(file, withoutFeed(settings));
    return { status: 'missing', changed: true, file, missingScripts };
  }
  if (status === 'current') return { status, changed: false, file, missingScripts };
  write(file, withFeed(settings));
  return { status: 'current', changed: true, file, missingScripts };
}

// [SCOPE 165 / T038] BEGIN — the session pre-push block in the git pre-push hook (FR-010, DQ-31)
// The block sits right after the shebang, between its marker lines. It only ever touches those lines:
// the rest of the hook is kept byte for byte. A hook this installer creates is marked in its BEGIN line,
// so --uninstall can remove the file again when nothing else is left in it.
const PRE_PUSH_BEGIN = '# BEGIN wxKanban session pre-push';
// BEGIN-line flags. CREATED: the whole hook was made by this installer. NO_NEWLINE: the shebang had no
// newline when the block went in, so --uninstall takes back the newline it added.
const PRE_PUSH_CREATED = `${PRE_PUSH_BEGIN} (created by install.mjs)`;
const PRE_PUSH_NO_NEWLINE = `${PRE_PUSH_BEGIN} (shebang had no newline)`;
const PRE_PUSH_END = '# END wxKanban session pre-push';
// The guard skips quietly when node is missing or the script is not in this checkout (a consumer
// without the script must not have every push refused, and a missing node must not block pushes).
const PRE_PUSH_TAIL_LINES = [
  '# Refuses a push from a Claude Code session running a Session Instruction turn (SPEC-165 FR-010).',
  '# Managed by _wxAI/remote/install.mjs: nothing between these markers is kept by a re-install.',
  'if [ -f _wxAI/remote/session-prepush.mjs ] && command -v node >/dev/null 2>&1; then',
  '  node _wxAI/remote/session-prepush.mjs </dev/null || exit 1',
  'fi',
  PRE_PUSH_END,
];
// LF or CRLF: the block is written with the hook file's own line endings.
const PRE_PUSH_BLOCK_RE = /^# BEGIN wxKanban session pre-push[^\r\n]*\r?\n[\s\S]*?^# END wxKanban session pre-push\r?\n/m;
// A hook that already calls the script by hand (this repo's .husky/pre-push) is left alone. Only a
// live call counts: a comment that merely names the script does not (the block is then added).
const PRE_PUSH_CALLED_BY_HAND = /^[^#\n]*_wxAI\/remote\/session-prepush\.mjs/m;

/** The block's tail lines with the given line ending. */
function tailText(eol) {
  return PRE_PUSH_TAIL_LINES.join(eol) + eol;
}

/** The line ending the hook file uses (CRLF only when the file has CRLF). */
function eolOf(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

/** The BEGIN line of a block, without its line ending. */
function beginLineOf(block) {
  return block.slice(0, block.indexOf('\n')).replace(/\r$/, '');
}

/**
 * The folder git runs its hooks from. git resolves core.hooksPath (relative to the top level, where
 * hooks run) and the hooks folder itself (a linked worktree's, or a .git file's) with rev-parse, so
 * every checkout is covered from any subfolder. Null outside a repository.
 */
function hooksDir(root) {
  const git = (args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, windowsHide: true }).trim();
  let top;
  try { top = git(['rev-parse', '--show-toplevel']); } catch { return null; }
  let configured = '';
  try { configured = git(['config', '--get', 'core.hooksPath']); } catch { configured = ''; }
  if (configured) return isAbsolute(configured) ? configured : resolve(top, configured);
  return resolve(root, git(['rev-parse', '--git-path', 'hooks']));
}

/** The marked block as it stands in the text, or null. */
function blockIn(text) {
  const m = PRE_PUSH_BLOCK_RE.exec(text);
  return m ? m[0] : null;
}

/** Writes the block after the shebang line, or first when there is none. */
function withPrePush(text, eol) {
  if (!text.startsWith('#!')) return `${PRE_PUSH_BEGIN}${eol}${tailText(eol)}${text}`;
  const nl = text.indexOf('\n');
  if (nl < 0) return `${text}${eol}${PRE_PUSH_NO_NEWLINE}${eol}${tailText(eol)}`;
  return text.slice(0, nl + 1) + PRE_PUSH_BEGIN + eol + tailText(eol) + text.slice(nl + 1);
}

/**
 * 'current' | 'stale' | 'missing' | 'covered' (this repo's hook calls the script by hand) | 'no-git'.
 * install: adds the block or updates a stale one, creating the hook (mode 0755) when absent; never
 * replaces other content. uninstall: removes only the block; a hook this installer created that is
 * then only a shebang is removed. check: report only.
 */
export function installPrePush(root, { mode = 'install' } = {}) {
  const dir = hooksDir(root);
  if (!dir) return { status: 'no-git', changed: false, file: null };
  const file = join(dir, 'pre-push');
  const text = existsSync(file) ? readFileSync(file, 'utf8') : null;
  const block = text === null ? null : blockIn(text);
  if (text !== null && block === null && PRE_PUSH_CALLED_BY_HAND.test(text)) {
    return { status: 'covered', changed: false, file };
  }
  const eol = text === null ? '\n' : eolOf(text);
  const current = block !== null && tailOfBlock(block) === tailText('\n');
  if (mode === 'check') {
    return { status: current ? 'current' : block !== null ? 'stale' : 'missing', changed: false, file };
  }
  if (mode === 'uninstall') {
    if (block === null) return { status: 'missing', changed: false, file };
    let rest = text.replace(PRE_PUSH_BLOCK_RE, '');
    const bareShebang = /^#![^\n]*\r?\n$/.test(rest);
    if (beginLineOf(block).startsWith(PRE_PUSH_CREATED) && bareShebang) {
      unlinkSync(file);
    } else {
      if (beginLineOf(block).startsWith(PRE_PUSH_NO_NEWLINE) && bareShebang) rest = rest.replace(/\r?\n$/, '');
      writeFileSync(file, rest);
    }
    return { status: 'missing', changed: true, file };
  }
  if (text === null) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, `#!/bin/sh\n${PRE_PUSH_CREATED}\n${tailText('\n')}`);
    chmodSync(file, 0o755);
    return { status: 'current', changed: true, file };
  }
  if (current) return { status: 'current', changed: false, file };
  // A stale block keeps its BEGIN line (and its flags); only the tail is rewritten, in the file's line endings.
  const next = block !== null
    ? text.replace(PRE_PUSH_BLOCK_RE, () => `${beginLineOf(block)}${eol}${tailText(eol)}`)
    : withPrePush(text, eol);
  writeFileSync(file, next);
  return { status: 'current', changed: true, file };
}

/** The tail of a block (everything after its BEGIN line), with LF line endings. */
function tailOfBlock(block) {
  return block.slice(block.indexOf('\n') + 1).replace(/\r\n/g, '\n');
}
// [SCOPE 165 / T038] END

function main(argv) {
  const i = argv.indexOf('--root');
  const root = resolve(i >= 0 && argv[i + 1] ? argv[i + 1] : process.cwd());
  const mode = argv.includes('--uninstall') ? 'uninstall' : argv.includes('--check') ? 'check' : 'install';
  let result;
  try {
    result = installFeed(root, { mode });
  } catch (e) {
    process.stderr.write(`Session-feed hook: could not read ${settingsFile(root)} (${e instanceof Error ? e.message : e}). Fix the file; nothing was changed.\n`);
    process.exit(2);
  }
  const verb = mode === 'check' ? `are ${result.status}` : result.changed ? (mode === 'uninstall' ? 'removed' : 'installed') : `already ${result.status}`;
  process.stdout.write(`Session-feed hook ${verb} (${result.file})\n`);
  // [SCOPE 165 / T038] MODIFIED-BY — the session pre-push block in the git pre-push hook (FR-010)
  let pre;
  try {
    pre = installPrePush(root, { mode });
  } catch (e) {
    process.stderr.write(`Session pre-push hook: could not update the git pre-push hook (${e instanceof Error ? e.message : e}). Fix it and run again.\n`);
    process.exit(2);
  }
  if (pre.status === 'no-git') {
    process.stdout.write(`Session pre-push hook not ${mode === 'uninstall' ? 'checked' : 'installed'}: ${root} is not a git repository\n`);
  } else if (pre.status === 'covered') {
    process.stdout.write(`Session pre-push hook is called by hand in ${pre.file}; no block added\n`);
  } else {
    const preVerb = mode === 'check' ? `are ${pre.status}` : pre.changed ? (mode === 'uninstall' ? 'removed' : 'installed') : `already ${pre.status}`;
    process.stdout.write(`Session pre-push hook ${preVerb} (${pre.file})\n`);
  }
  if (mode !== 'uninstall' && result.missingScripts.length) {
    process.stderr.write(`Warning: missing in ${join(root, '_wxAI', 'remote')}: ${result.missingScripts.join(', ')}.\n`);
  }
  const scriptsMissing = mode !== 'uninstall' && result.missingScripts.length > 0;
  // No git repository: nothing can be pushed from it, so there is no hook to check.
  const preBad = mode === 'check' && !['current', 'covered', 'no-git'].includes(pre.status);
  process.exit(scriptsMissing || preBad || (mode === 'check' && result.status !== 'current') ? 1 : 0);
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('_wxAI/remote/install.mjs')) main(process.argv.slice(2));
// [SCOPE 155 / T002] END
