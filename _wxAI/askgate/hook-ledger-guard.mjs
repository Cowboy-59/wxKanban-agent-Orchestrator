#!/usr/bin/env node
// Claude Code PreToolUse hook: agents never write decisions/ledger.yaml (SPEC-142 FR-002).
//
// Denies Edit, Write, MultiEdit and NotebookEdit aimed at a decisions/ledger.yaml, and Bash commands
// that redirect into it, tee/sed -i/mv/cp/rm/truncate it, or use PowerShell write cmdlets on it.
// A hook deny holds in every permission mode, bypass included. The ledger script's own writes
// happen inside node (not through a tool call), and `node _wxAI/askgate/ledger.mjs append ...` does
// not match any write pattern, so it is allowed. Reads (cat, grep, check) are allowed.
//
// Output: the deny JSON on stdout, or nothing ("no opinion") for every other call.

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
// The ledger, and the owner's review list of KAIN's answers (Amendment A): both owner-path only.
const LEDGER_RE = /decisions[\\/](?:ledger|kain-replies)\.yaml(?![\w-]|\.\w)/i;

export const DENY_MESSAGE =
  'decisions/ledger.yaml is append-only and is written only by the ledger script, never directly by an agent. ' +
  'Entries are added with: node _wxAI/askgate/ledger.mjs append --file <entry.json> --approved-by <who>, ' +
  'and only for a decision the owner approved. Do not edit, overwrite, move or delete the ledger.';

export const DENY_REPLIES_MESSAGE =
  "decisions/kain-replies.yaml is the owner's review list of KAIN's answers. Only the bridge (a KAIN answer in the room) and the owner's review " +
  '(node _wxAI/askgate/kain.mjs review <KR-id> approve|change|reject) write it. Do not edit, overwrite, move or delete it.';

const deny = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
const messageFor = (text) => (/kain-replies\.yaml/i.test(String(text ?? '')) && !/ledger\.yaml/i.test(String(text ?? '')) ? DENY_REPLIES_MESSAGE : DENY_MESSAGE);

// [SCOPE 142 / T003] BEGIN — Deny direct agent writes to decisions/ledger.yaml (FR-002)
export function isLedgerPath(p) {
  return typeof p === 'string' && LEDGER_RE.test(p.replace(/\\/g, '/').replace(/\//g, '/'));
}
// [SCOPE 142 / T003] END

// [SCOPE 142 / T003] BEGIN — Deny direct agent writes to decisions/ledger.yaml (FR-002)
function segments(command) {
  return command.split(/&&|\|\||[;|\n]/).map((s) => s.trim()).filter(Boolean);
}
// [SCOPE 142 / T003] END

/** A path word naming the decisions folder itself, or a glob inside it ("decisions", "./decisions/", "decisions/*"). */
const DIR_WORD_RE = /^(?:.*[\\/])?decisions(?:[\\/](?:\*.*)?)?$/i;
const REMOVERS = new Set(['rm', 'rmdir', 'mv', 'del', 'rd', 'erase', 'remove-item', 'move-item', 'rename-item', 'ri', 'mi']);

/** True when a Bash command would delete or move the whole decisions folder (found live: rm -rf decisions). */
// [SCOPE 142 / T003] BEGIN — Deny direct agent writes to decisions/ledger.yaml (FR-002)
export function bashRemovesDecisionsDir(command) {
  for (const seg of segments(String(command))) {
    const words = seg.split(/\s+/).map((w) => w.replace(/^["'`]|["'`]$/g, ''));
    let head = (words[0] ?? '').replace(/^.*[\\/]/, '').toLowerCase();
    let args = words.slice(1);
    if (head === 'git' && /^(rm|mv|clean)$/i.test(args[0] ?? '')) {
      head = 'rm';
      args = args.slice(1);
    }
    if (REMOVERS.has(head) && args.some((a) => DIR_WORD_RE.test(a))) return true;
  }
  return false;
}
// [SCOPE 142 / T003] END

/** True when a Bash command would write, replace, move or delete the ledger. */
// [SCOPE 142 / T003] BEGIN — Deny direct agent writes to decisions/ledger.yaml (FR-002)
// MODIFIED-BY: [SCOPE 142 / T003] — removing or moving the whole decisions folder counts too
export function bashWritesLedger(command) {
  if (bashRemovesDecisionsDir(command)) return true;
  if (!LEDGER_RE.test(String(command))) return false;
  // 1. a redirect whose target is the ledger:  > file, >> file, 1>file, &> file
  if (/(?:^|[^<>=\-])\d*&?>>?\s*["']?(?:[^\s;|&"']*[\\/])?decisions[\\/](?:ledger|kain-replies)\.yaml(?![\w-]|\.\w)/i.test(command)) return true;
  for (const seg of segments(command)) {
    if (!LEDGER_RE.test(seg)) continue;
    const words = seg.split(/\s+/).map((w) => w.replace(/^["'`]|["'`]$/g, ''));
    const head = (words[0] ?? '').replace(/^.*[\\/]/, '').toLowerCase();
    const last = words[words.length - 1] ?? '';
    if (head === 'tee') return true;
    if (head === 'sed' && words.some((w) => /^-[A-Za-z]*i|^--in-place/.test(w))) return true;
    if ((head === 'perl' || head === 'ruby') && words.some((w) => /^-[A-Za-z]*i/.test(w))) return true;
    if (head === 'mv' || head === 'rm' || head === 'del' || head === 'truncate' || head === 'shred' || head === 'unlink') return true;
    if (head === 'cp' && isLedgerPath(last)) return true;
    if (head === 'dd' && words.some((w) => /^of=/.test(w) && isLedgerPath(w))) return true;
    if (/^(set-content|add-content|out-file|clear-content|remove-item|move-item|copy-item|new-item|rename-item)$/i.test(head)) return true;
    if (words.some((w) => /^(set-content|add-content|out-file|clear-content|remove-item)$/i.test(w))) return true;
    // an inline interpreter writing to it
    if (/\b(?:node|python3?|ruby|perl)\b.*\b(?:writeFile|appendFile|open\s*\(|write_text|File\.write)/i.test(seg) && !/_wxAI[\\/]askgate[\\/]ledger\.mjs/i.test(seg)) return true;
  }
  return false;
}
// [SCOPE 142 / T003] END

// [SCOPE 164 / T001] BEGIN — Deny direct agent writes to the owner's preferences and answer history (FR-001)
// [SCOPE 164 / T001] MODIFIED-BY — review fix: whole-command checks (split node -e, cd then a bare name, wrappers, more writers)
// The owner's preferences (~/.wxai/preferences.yaml) and answer history (~/.wxai/pref-answers.jsonl)
// are written only by node _wxAI/askgate/prefs.mjs (add, promote, revoke, record on the owner's word).
const PREFS_RE = /\.wxai[\\/](?:preferences\.yaml|pref-answers\.jsonl)(?![\w-]|\.\w)/i;
/** A bare preferences file name; counts when the command also names a .wxai folder (cd ~/.wxai, a variable, a join). */
const PREFS_NAME_RE = /(?:^|[^\w.-])(?:preferences\.yaml|pref-answers\.jsonl)(?![\w-]|\.\w)/i;
const PREFS_WRITERS = new Set([
  'tee', 'mv', 'rm', 'del', 'cp', 'truncate', 'shred', 'unlink', 'dd', 'touch', 'ln', 'install', 'rsync', 'scp',
  'copy', 'move', 'ren', 'rename', 'erase', 'xcopy', 'robocopy',
  'set-content', 'add-content', 'out-file', 'clear-content', 'remove-item', 'move-item', 'copy-item', 'new-item', 'rename-item',
  'sc', 'ac', 'clc', 'ri', 'mi', 'cpi', 'ni', 'rni',
]);
/** Words that run the next word as the command: env, nohup, xargs, sudo ... */
const WRAPPERS = new Set(['env', 'nohup', 'xargs', 'sudo', 'doas', 'command', 'exec', 'builtin', 'time', 'nice', 'ionice', 'stdbuf', 'timeout', 'busybox', 'noglob', 'nocorrect']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'cmd', 'cmd.exe', 'pwsh', 'powershell', 'powershell.exe']);
const INTERP_RE = /\b(?:node|nodejs|deno|bun|python[\d.]*|py|ruby|perl|php|pwsh|powershell)\b/i;
const WRITE_API_RE = /\b(?:writeFile|appendFile|createWriteStream|copyFile|cpSync|cp\s*\(|rename|unlink|rm|rmSync|truncate|ftruncate|symlink|open\s*\(|write_text|write_bytes|File\.(?:write|open|delete|rename)|shutil|os\.(?:replace|remove)|FileUtils|WriteAll\w*|set-content|add-content|out-file)/i;
const EVAL_FLAG_RE = /^(?:-e|--eval|-p|--print|-r|--require|--import|--loader|--experimental-loader)(?:=.*)?$/i;

/** Slashes one way, quotes gone, doubled slashes and ./ and dir/../ folded, so a disguised path still reads as itself. */
function normPathText(s) {
  let t = String(s ?? '').replace(/\\/g, '/').replace(/["'`]/g, '').replace(/\/{2,}/g, '/').replace(/\/\.(?=\/)/g, '');
  for (let k = 0; k < 20; k++) {
    const next = t.replace(/\/(?!\.\.\/)[^/\s]+\/\.\.\//, '/');
    if (next === t) break;
    t = next;
  }
  return t;
}

const base = (w) => String(w ?? '').replace(/^.*\//, '').toLowerCase();

/** The real command of a segment: env assignments and wrappers (with their flags) stripped. */
function realHead(words) {
  let i = 0;
  let viaXargs = false;
  for (;;) {
    while (i < words.length && /^\w+=/.test(words[i])) i++;
    const w = base(words[i]);
    if (!WRAPPERS.has(w)) return { head: w, rest: words.slice(i + 1), viaXargs };
    if (w === 'xargs') viaXargs = true;
    i++;
    while (i < words.length && (/^-/.test(words[i]) || /^\d+(?:\.\d+)?[smhd]?$/.test(words[i]))) {
      if (/^-(?:I|n|P|s|u|g|L|d|a|E|C)$/.test(words[i]) && i + 1 < words.length) i++;
      i++;
    }
  }
}

/** The one allowed form: node _wxAI/askgate/prefs.mjs <subcommand> ..., with no inline code. */
function isPrefsScriptRun(head, rest) {
  if (head !== 'node' && head !== 'node.exe') return false;
  if (rest.some((w) => EVAL_FLAG_RE.test(w))) return false;
  return /(?:^|\/)_wxai\/askgate\/prefs\.mjs$/i.test(rest[0] ?? '');
}

/** One segment's words write a preferences file (mentions = this segment names the file). */
function segmentWrites(words, mentions, depth = 0) {
  const { head, rest, viaXargs } = realHead(words);
  if (!mentions && !viaXargs) return false;
  if (PREFS_WRITERS.has(head)) return true;
  if ((head === 'sed' || head === 'perl' || head === 'ruby') && rest.some((w) => /^-[A-Za-z]*i|^--in-place/.test(w))) return true;
  if (rest.some((w) => /^(set-content|add-content|out-file|clear-content|remove-item|move-item|copy-item|new-item|rename-item)$/i.test(w))) return true;
  if (SHELLS.has(head) && depth < 3) {
    const inner = rest.filter((w) => !/^(?:-|\/c$)/i.test(w));
    if (inner.length && segmentWrites(inner, mentions, depth + 1)) return true;
  }
  return false;
}

export const DENY_PREFS_MESSAGE =
  "~/.wxai/preferences.yaml and ~/.wxai/pref-answers.jsonl are the owner's decision preferences and answer history. An agent never writes them. " +
  'They change only through node _wxAI/askgate/prefs.mjs (add, promote or revoke --approved-by <owner>), on the owner\'s answer.';

export function isPreferencesPath(p) {
  return typeof p === 'string' && PREFS_RE.test(normPathText(p));
}

export function bashWritesPreferences(command) {
  const cmd = normPathText(command);
  const wxaiNamed = /\.wxai\b/i.test(cmd);
  const names = (text) => PREFS_RE.test(text) || (wxaiNamed && PREFS_NAME_RE.test(text));
  if (!names(cmd)) return false;
  // 1. a redirect into it, by path or (after cd ~/.wxai, or via a variable) by bare name
  if (/(?:^|[^<>=\-])\d*&?>[>|]?\s*(?:[^\s;|&]*\/)?(?:preferences\.yaml|pref-answers\.jsonl)(?![\w-]|\.\w)/i.test(cmd)) return true;
  // 2. per segment: the real command (wrappers stripped) is a writer, sed -i, a write cmdlet, or a shell -c running one
  const others = [];
  for (const seg of segments(cmd)) {
    const words = seg.split(/\s+/).filter(Boolean);
    const { head, rest } = realHead(words);
    if (isPrefsScriptRun(head, rest)) continue;
    others.push(seg);
    if (segmentWrites(words, names(seg))) return true;
  }
  // 3. inline code that writes, judged on the whole command so a ; or | inside node -e "..." cannot split it apart
  const code = others.join(' ; ');
  return INTERP_RE.test(code) && WRITE_API_RE.test(code);
}
// [SCOPE 164 / T001] END

/** Decide one hook call. Returns the deny JSON, or null for "no opinion". */
// [SCOPE 142 / T003] BEGIN — Deny direct agent writes to decisions/ledger.yaml (FR-002)
// [SCOPE 164 / T001] MODIFIED-BY — also denies agent writes to the owner's preferences files (FR-001)
export function decideLedgerGuard(input) {
  if (input?.hook_event_name && input.hook_event_name !== 'PreToolUse') return null;
  const tool = input?.tool_name;
  const ti = input?.tool_input ?? {};
  if (EDIT_TOOLS.has(tool)) {
    if (isLedgerPath(ti.file_path) || isLedgerPath(ti.notebook_path)) return deny(messageFor(ti.file_path ?? ti.notebook_path));
    if (isPreferencesPath(ti.file_path) || isPreferencesPath(ti.notebook_path)) return deny(DENY_PREFS_MESSAGE);
    return null;
  }
  if (tool === 'Bash') {
    if (bashWritesLedger(ti.command ?? '')) return deny(messageFor(ti.command));
    return bashWritesPreferences(ti.command ?? '') ? deny(DENY_PREFS_MESSAGE) : null;
  }
  return null;
}
// [SCOPE 142 / T003] END

// [SCOPE 142 / T003] BEGIN — Deny direct agent writes to decisions/ledger.yaml (FR-002)
async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return; // not a hook call; no opinion
  }
  const out = decideLedgerGuard(input);
  if (out) process.stdout.write(JSON.stringify(out));
}
// [SCOPE 142 / T003] END

if (process.argv[1]?.replace(/\\/g, '/').endsWith('_wxAI/askgate/hook-ledger-guard.mjs')) main();

