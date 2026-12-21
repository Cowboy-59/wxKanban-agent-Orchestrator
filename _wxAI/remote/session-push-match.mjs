// [SCOPE 165 / T022] BEGIN — does a command line run git push (FR-010, DQ-22)
// [SCOPE 165 / T029] MODIFIED-BY — reader fails closed (DQ-33)
// [SCOPE 165 / T034] MODIFIED-BY — refuses by tripwire where it cannot follow the shell (DQ-37)
// [SCOPE 165 / T036] MODIFIED-BY — an alias lookup that throws is unclear (DQ-41)
// Does a shell command line run git push? Read the way a shell reads it, not matched as text:
// quoting, escapes, redirections, substitutions, here-documents, text handed to a shell (`sh -c`,
// eval, a pipe into a shell), same-line shell aliases and git aliases are followed. Plain Node ESM,
// no dependencies, never runs anything.
// Verdicts: 'push' (it does), 'unclear' (cannot be read as certainly not a push), null (it does not).
// It fails closed (DQ-33): a command word or runner text that is not written out, a here-document
// that never ends, text it cannot read and a line it cannot read in time are all 'unclear'.
//
// What it cannot see, by design: a push made inside a script or program the command starts (a
// script file, `make`, npm scripts, `ssh host ...`, `node -e` / `python -c` code that builds the
// command), a shell alias or function defined in a profile, an external `git-<name>` program, a git
// alias held only in a repository reached by `cd`, and tools that push for git (`git flow ...
// publish`, `gh`). Interpreter code that spells git and push in plain words is refused.
// DQ-37: where it cannot follow the shell exactly it does not model more of it; a tripwire makes the
// line 'unclear' instead (a blank bash does not split on, an odd here-document tag, a shell fed from a
// process substitution, arithmetic on text, `hash -p`, a mistyped push git may autocorrect, text it
// would have to build past its maximum length).
// DQ-39: five more (PS4 and its kin named as a word, a subscript substitution on any line,
// BASH_CMDS / BASH_ALIASES, an abbreviated `env --split-string`, `script` with no -c).
// DQ-42: a git subcommand that is not built in is answered from the alias read only where git is the
// first command of the line; anywhere else (after `cd`, a write, inside a subshell or another shell)
// it is unclear unless the read shows a push.

// An opening or closing brace inside a pattern or string is written \x7b / \x7d: the fence audit
// counts braces as text.
const MARK = '\u0001'; // left in a word's text where an expansion or substitution sits
const MAX_DEPTH = 6;
const MAX_ALIASES = 16;
const BUDGET_MS = 1500;
const MAX_LENGTH = 200_000;

const GIT_OPTION_WITH_VALUE = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source']);
const PUSH_COMMANDS = new Set(['push', 'send-pack', 'http-push']);
const GIT_DASH_PUSH = new Set(['git-push', 'git-send-pack', 'git-http-push']);
// Git's own commands (git 2.43, `git --list-cmds=builtins`): an alias cannot shadow them. Names git
// finds as programs on its exec path (gui, citool, filter-branch, mergetool, request-pull, submodule,
// http-push...) are not here: an alias may stand in for one where the program is missing.
const GIT_BUILTINS = new Set(
  ('add am annotate apply archive bisect blame branch bugreport bundle cat-file check-attr check-ignore check-mailmap ' +
    'check-ref-format checkout checkout--worker checkout-index cherry cherry-pick clean clone column commit commit-graph ' +
    'commit-tree config count-objects credential credential-cache credential-cache--daemon credential-store describe ' +
    'diagnose diff diff-files diff-index diff-tree difftool fast-export fast-import fetch fetch-pack fmt-merge-msg ' +
    'for-each-ref for-each-repo format-patch fsck fsck-objects fsmonitor--daemon gc get-tar-commit-id grep hash-object ' +
    'help hook index-pack init init-db interpret-trailers log ls-files ls-remote ls-tree mailinfo mailsplit maintenance ' +
    'merge merge-base merge-file merge-index merge-ours merge-recursive merge-recursive-ours merge-recursive-theirs ' +
    'merge-subtree merge-tree mktag mktree multi-pack-index mv name-rev notes pack-objects pack-redundant pack-refs ' +
    'patch-id pickaxe prune prune-packed pull push range-diff read-tree rebase receive-pack reflog remote remote-ext ' +
    'remote-fd repack replace rerere reset restore rev-list rev-parse revert rm send-pack shortlog show show-branch ' +
    'show-index show-ref sparse-checkout stage stash status stripspace submodule--helper switch symbolic-ref tag ' +
    'unpack-file unpack-objects update-index update-ref update-server-info upload-archive upload-archive--writer ' +
    'upload-pack var verify-commit verify-pack verify-tag version whatchanged worktree write-tree').split(' '),
);
// Subcommands that take a command line as an argument (foreach, run, --exec, --*-filter).
const GIT_TEXT_ARGS = new Set(['submodule', 'bisect', 'rebase', 'filter-branch', 'difftool', 'mergetool']);
// Config keys whose value git runs as a command line.
const RUN_KEY = /^(?:core\.(?:editor|pager|sshcommand|askpass|fsmonitor|gitproxy)|sequence\.editor|pager\..+|diff\.external|diff\..+\.(?:command|textconv)|difftool\..+\.cmd|mergetool\..+\.cmd|merge\..+\.driver|filter\..+\.(?:clean|smudge|process)|credential(?:\..+)?\.helper|gpg(?:\..+)?\.program|interactive\.difffilter|uploadpack\.packobjectshook|remote\..+\.(?:uploadpack|receivepack))$/i;
// Variables whose value git (or ssh under it) runs as a command line.
const S3_VARS = new Set(['GIT_EDITOR', 'GIT_SEQUENCE_EDITOR', 'GIT_PAGER', 'PAGER', 'GIT_SSH_COMMAND', 'GIT_SSH', 'EDITOR', 'VISUAL', 'GIT_EXTERNAL_DIFF', 'GIT_ASKPASS', 'SSH_ASKPASS', 'PROMPT_COMMAND', 'PS0', 'PS1', 'PS2', 'PS4', 'GIT_PROXY_COMMAND']);
// DQ-37: variables that name a file a shell runs at start: a file the reader cannot read is unclear.
const STARTUP_FILE_VARS = new Set(['BASH_ENV', 'ENV']);
// DQ-37: characters bash does not split words on (only space, tab and newline are blanks), outside quotes.
const ODD_BLANK = /[\x00-\x08\x0b-\x1f\x7f\x85\xa0\u1680\u180e\u2000-\u200f\u2028-\u202f\u205f-\u2064\u3000\ufeff]/;
// DQ-39: a variable the shell runs or reads commands from, named as a whole word (`printf -v PS4`,
// `read PS4`, `mapfile PS4`) or as the target of a name reference (`declare -n r=PS4`).
const SHELL_VAR = new RegExp('^(?:' + [...S3_VARS, ...STARTUP_FILE_VARS].join('|') + ')(?:\\[[^\\]]*\\])?$');
const shellVarWord = (t) => SHELL_VAR.test(t) || SHELL_VAR.test(t.slice(t.lastIndexOf('=') + 1));
// DQ-39: names that bind a name to a program (as `hash -p` does), anywhere outside a comment.
const BIND_TABLE = /BASH_(?:CMDS|ALIASES)/g;
// DQ-39: programs whose arguments may hold `a[$(…)]` as their own text (the DQ-37 arithmetic-line
// condition is dropped; only these, as the first word of their command, are exempt).
const OWN_TEXT = new Set(['awk', 'sed', 'grep', 'rg']);
// DQ-37: heads whose argument words are never run as programs (a shell or xargs word there is a name).
const NAME_ARGS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'which', 'whereis', 'type', 'man', 'info', 'ls', 'file', 'stat', 'pgrep', 'pkill', 'killall', 'pidof', 'apt', 'apt-get', 'dnf', 'yum', 'brew', 'pacman', 'head', 'tail', 'wc', 'sort', 'uniq', 'cut', 'tr', 'cat', 'less', 'more', 'touch', 'mkdir', 'rm', 'cp', 'mv', 'ln', 'chmod', 'chown', 'test', '[', '[[']);
const GIT_CONFIG_ENV = /^GIT_CONFIG_(?:PARAMETERS|COUNT|KEY_\w+|VALUE_\w+)$/;
// Something on the line may set or move git config: an alias it defines is not known here.
const CONFIG_LINE = /\bconfig\b|alias\.|\.gitconfig|\.git\/config|include\.|GIT_CONFIG|GIT_DIR|\bHOME=|XDG_CONFIG_HOME=/;

const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '\x7b', '\x7d', 'fi', 'done', 'esac', 'coproc']);
const LEX_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '\x7b', 'time']);
const FED_PREFIXES = new Set(['env', 'command', 'builtin', 'nohup', 'chronic', 'unbuffer', 'busybox', 'setsid', 'exec', 'time', 'sudo', 'doas', 'nice', 'ionice', 'stdbuf', 'caffeinate', 'timeout', 'flock']);
const GROUP_END = new Set(['\x7d', 'done', 'fi', 'esac']);
const DECLARE = new Set(['export', 'declare', 'typeset', 'local', 'readonly']);
const MENTION = new Set(['echo', 'printf', 'write-output', 'write-host', 'write', 'print']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'mksh', 'yash', 'posh', 'rbash', 'fish', 'tcsh', 'csh', 'pwsh', 'powershell', 'cmd']);
const TEXT_RUNNERS = new Set(['eval', 'trap', 'watch']);
const PS_TEXT_RUNNERS = new Set(['iex', 'invoke-expression', 'invoke-command', 'icm']);
const START_PROCESS = new Set(['start-process', 'saps', 'start']);
const DASH_C_RUNNERS = new Set(['script', 'su', 'runuser']);
// Interpreters: code that spells git and push in plain words is refused (DQ-33 addition).
const INTERPRETERS = new Set(['perl', 'node', 'nodejs', 'python', 'python2', 'python3', 'ruby', 'php', 'awk', 'gawk', 'mawk', 'nawk', 'lua', 'deno', 'bun', 'make', 'gmake', 'osascript', 'tclsh', 'jshell', 'groovy']);
const STDIN_PATHS = new Set(['/dev/stdin', '/dev/fd/0', '/proc/self/fd/0', '-']);
const PS_VALUE_OPTS = new Set(['executionpolicy', 'ex', 'ep', 'workingdirectory', 'wd', 'wo', 'configurationname', 'config', 'inputformat', 'inp', 'if', 'outputformat', 'of', 'o', 'windowstyle', 'w', 'win', 'psconsolefile', 'version', 'v', 'custompipename', 'settingsfile', 'sett']);
const PS_SWITCHES = new Set(['wait', 'nonewwindow', 'passthru', 'usenewenvironment', 'loaduserprofile', 'whatif', 'confirm', 'nnw']);
const ANSI = Object.freeze({ n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' });

/** True when the text ends in an odd number of backslashes (a backslash-newline follows it). */
const oddTail = (t) => {
  let b = 0;
  for (let j = t.length - 1; j >= 0 && t[j] === '\\'; j--) b++;
  return b % 2 === 1;
};
const baseName = (t) => t.split(/[\\/]/).pop().toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/, '');
const worse = (a, b) => (a === 'push' || b === 'push' ? 'push' : a === 'unclear' || b === 'unclear' ? 'unclear' : null);

/** Wall-clock budget: a line that cannot be read in time is not known to be safe. */
function tick(S) {
  if ((++S.ticks & 255) === 0 && Date.now() > S.deadline) throw new Error('push reader: out of time');
}

/**
 * Split a command line into commands. A command is { words, sep, here, docs, inFrom }: `sep` is the
 * separator that ended it (`|`, `;`, `&&`, `||`, `&`, newline, `(`, `)`), `here` its here-strings,
 * `docs` its here-documents ({ tag, quoted, strip, body, dyn }; body null = never closed), `inFrom`
 * the word its stdin is redirected from. Each word is { t, dyn, q, whole }: `dyn` is 'split' when it
 * holds an unquoted expansion or glob (it may become several words), 'opaque' when the expansion is
 * quoted, false when the word is fully known; `whole` when it is one double-quoted string. `nested`
 * holds what substitutions run (the same shape). `bad`: text the shell would not read as written
 * here (a quote or here-document never closed).
 */
function lexAt(src, ps, start, close, S, body = false) {
  const n = src.length;
  const cmds = [];
  const nested = [];
  let bad = false;
  let words = [];
  let here = [];
  let docs = [];
  let inFrom = null;
  let procRedir = false; // DQ-37: a redirection to a process substitution (`exec > >(sh)`)
  let cur = null;
  let redir = null; // where the next word goes: 'drop', 'in', 'here'
  let depth = 0;
  const pending = []; // here-documents whose bodies start at the next newline
  const cases = []; // 'subject' | 'pat' | 'body' per open `case`
  const esc = ps ? '`' : '\\';
  let i = start;

  const word = () => (cur ??= { t: '', dyn: false, q: false, whole: false });
  const mark = (kind) => {
    const w = word();
    if (w.dyn !== 'split') w.dyn = kind;
  };
  const dynMark = (kind) => {
    mark(kind);
    cur.t += MARK;
  };
  const cmdPos = () => words.every((w) => !w.q && !w.dyn && LEX_KEYWORDS.has(w.t));
  // DQ-42: the first command of this text, when nothing comes before it (no operator, `(`,
  // arithmetic or redirection); null once anything has.
  let first = null;
  let fresh = true;
  let redirSeen = false;
  const flush = (sep) => {
    redir = null;
    if (words.length || here.length || docs.length || inFrom || procRedir) {
      const c = { words, sep, here, docs, inFrom, procRedir };
      if (fresh) first = c;
      cmds.push(c);
      fresh = false;
    } else if (sep === '|' && cmds.length) cmds.push({ words: [], sep, here: [], docs: [], inFrom: null, procRedir: false }); // a group piped on
    if (sep !== '\n' || redirSeen) fresh = false;
    redirSeen = false;
    words = [];
    here = [];
    docs = [];
    inFrom = null;
    procRedir = false;
  };
  const endWord = () => {
    if (!cur) return;
    const w = cur;
    cur = null;
    if (redir) {
      const r = redir;
      redir = null;
      redirSeen = true;
      if (w.proc) procRedir = true;
      if (r === 'in') inFrom = w;
      else if (r === 'dup') inFrom = { ...w, t: w.t + MARK, dyn: 'split' }; // stdin from another descriptor: not known
      else if (r === 'out' && !w.dyn) S.written.add(w.t.replace(/^\.\//, ''));
      else if (r === 'here') here.push(w);
      return;
    }
    const lit = !ps && !w.q && !w.dyn;
    const top = cases.at(-1);
    if (lit && top === 'pat' && w.t === 'esac' && !words.length) {
      cases.pop();
      return;
    }
    if (lit && top === 'body' && w.t === 'esac' && cmdPos()) cases.pop();
    else if (lit && top === 'subject' && w.t === 'in') {
      words.push(w);
      cases[cases.length - 1] = 'pat';
      flush(';');
      return;
    } else if (lit && w.t === 'case' && cmdPos() && top !== 'pat') cases.push('subject');
    words.push(w);
  };
  const endCmd = (sep) => {
    endWord();
    flush(sep);
  };
  const atWordEnd = (j) => j >= n || /[ \t\n;&|<>()]/.test(src[j]) || (ps && /[\x7b\x7d]/.test(src[j]));

  // What `$(`, `<(` or `(` (PowerShell) runs: read it as commands, and go on after it.
  const substitution = (from, kind) => {
    const inner = lexAt(src, ps, from, ')', S);
    nested.push(inner);
    dynMark(kind);
    if (inner.end >= n) {
      bad = true;
      return n;
    }
    return inner.end + 1;
  };
  const procsub = (from) => {
    const fresh = !cur;
    const inner = lexAt(src, ps, from, ')', S);
    inner.proc = true; // DQ-37: what it reads is not known
    nested.push(inner);
    dynMark('split');
    if (fresh) cur.proc = inner;
    if (inner.end >= n) {
      bad = true;
      return n;
    }
    return inner.end + 1;
  };
  const backticks = (from, kind) => {
    let j = from;
    let s = '';
    while (j < n && src[j] !== '`') {
      tick(S);
      if (src[j] === '\\' && j + 1 < n) {
        s += '`$\\'.includes(src[j + 1]) ? src[j + 1] : src[j] + src[j + 1];
        j += 2;
      } else s += src[j++];
    }
    if (j >= n) bad = true;
    nested.push(lexAt(s, ps, 0, null, S));
    dynMark(kind);
    return j + 1;
  };
  // `$((`, `((` and `for ((`: matched to their own `))`; only substitutions inside are read. -1: not arithmetic.
  const arith = (from) => {
    let j = from;
    let d = 0;
    while (j < n) {
      tick(S);
      const ch = src[j];
      if (ch === '\\') j += 2;
      else if (ch === '$' && src[j + 1] === '(') {
        const k = src[j + 2] === '(' ? arith(j + 3) : -1;
        j = k >= 0 ? k : substitution(j + 2, 'split');
      } else if (ch === '$' && src[j + 1] === '\x7b') j = param(j + 2, 'split');
      else if (ch === '`') j = backticks(j + 1, 'split');
      else if (ch === '(') {
        d++;
        j++;
      } else if (ch === ')') {
        if (d > 0) {
          d--;
          j++;
        } else return src[j + 1] === ')' ? j + 2 : -1;
      } else j++;
    }
    return -1;
  };
  // A parameter expansion: read to its closing brace; substitutions inside are read.
  const param = (from, kind) => {
    let j = from;
    let d = 0;
    word();
    while (j < n) {
      tick(S);
      const ch = src[j];
      if (ch === esc) j += 2;
      else if (ch === '\x7d') {
        if (d === 0) {
          if (/@[PEA]$/.test(src.slice(from, j))) bad = true; // DQ-37: ${x@P} runs the text's substitutions
          dynMark(kind);
          return j + 1;
        }
        d--;
        j++;
      } else if (ch === '$' && src[j + 1] === '\x7b') {
        d++;
        j += 2;
      } else if (ch === '$' && src[j + 1] === '(') {
        const k = !ps && src[j + 2] === '(' ? arith(j + 3) : -1;
        j = k >= 0 ? k : substitution(j + 2, kind);
      } else if (ch === '`' && !ps) j = backticks(j + 1, kind);
      else if (ch === "'") {
        const k = src.indexOf("'", j + 1);
        if (k < 0) break;
        j = k + 1;
      } else if (ch === '"') j = dqScan(j + 1, '"', { t: '' });
      else j++;
    }
    bad = true;
    return n;
  };
  // `$...` at i: an expansion or substitution. Returns i when it is a plain `$`.
  const dollar = (j, inDq) => {
    const d1 = src[j + 1];
    const kind = inDq ? 'opaque' : 'split';
    if (d1 === '(') {
      if (!ps && src[j + 2] === '(') {
        const k = arith(j + 3);
        if (k >= 0) {
          dynMark(kind);
          return k;
        }
      }
      return substitution(j + 2, kind);
    }
    if (d1 === '\x7b') return param(j + 2, kind);
    if (!inDq && !ps && d1 === "'") return ansi(j + 2);
    if (!inDq && !ps && d1 === '"') {
      const k = dquote(j + 2);
      dynMark('opaque');
      return k;
    }
    if (d1 === undefined) return j;
    if (ps ? /[\w:?^$]/.test(d1) : /[\w@*#?!$-]/.test(d1)) {
      let k = j + 1;
      if (ps) while (k < n && /[\w:?^$]/.test(src[k])) k++;
      else if (/[A-Za-z_]/.test(d1)) while (k < n && /\w/.test(src[k])) k++;
      else k++;
      dynMark(kind);
      return k;
    }
    return j;
  };
  // `$'...'`: read to its closing quote honouring backslash escapes; it can spell any text.
  const ansi = (from) => {
    const w = word();
    w.q = true;
    let j = from;
    while (j < n && src[j] !== "'") {
      tick(S);
      if (src[j] === '\\' && j + 1 < n) {
        w.t += ANSI[src[j + 1]] ?? '';
        j += 2;
      } else w.t += src[j++];
    }
    if (j >= n) {
      bad = true;
      return n;
    }
    dynMark('opaque');
    return j + 1;
  };
  // Double-quoted text (or an unquoted here-document body when endCh is null) into word w.
  const dqScan = (from, endCh, w) => {
    let j = from;
    while (j < n) {
      tick(S);
      const d = src[j];
      if (endCh && d === endCh) {
        if (ps && src[j + 1] === endCh) {
          w.t += endCh;
          j += 2;
          continue;
        }
        return j + 1;
      }
      if (d === esc && j + 1 < n) {
        const e = src[j + 1];
        if (ps) w.t += e === 'n' ? '\n' : e === 't' ? '\t' : e === '0' ? '' : e;
        else if ('$`"\\\n'.includes(e)) {
          if (e !== '\n') w.t += e;
        } else w.t += d + e;
        j += 2;
        continue;
      }
      if (d === '$') {
        const k = dollar(j, true);
        if (k !== j) {
          j = k;
          continue;
        }
      }
      if (d === '`' && !ps) {
        j = backticks(j + 1, 'opaque');
        continue;
      }
      w.t += d;
      j++;
    }
    if (endCh) bad = true;
    return n;
  };
  const dquote = (from) => {
    const fresh = !cur;
    const w = word();
    w.q = true;
    const j = dqScan(from, '"', w);
    w.whole = fresh && atWordEnd(j);
    return j;
  };
  const single = (from) => {
    const w = word();
    w.q = true;
    let j = from;
    for (;;) {
      const k = src.indexOf("'", j);
      if (k < 0) {
        bad = true;
        w.t += src.slice(j);
        return n;
      }
      w.t += src.slice(j, k);
      if (ps && src[k + 1] === "'") {
        w.t += "'";
        j = k + 2;
        continue;
      }
      return k + 1;
    }
  };
  // A here-document operator at i (`<<` or `<<-`): its tag is the word after quote removal.
  const heredoc = (j) => {
    j += 2;
    const strip = src[j] === '-';
    if (strip) j++;
    while (src[j] === ' ' || src[j] === '\t') j++;
    const from = j;
    let tag = '';
    let quoted = false;
    while (j < n) {
      const ch = src[j];
      if (/[ \t\n;&|<>()]/.test(ch)) break;
      if (ch === "'" || ch === '"') {
        const k = src.indexOf(ch, j + 1);
        if (k < 0) {
          bad = true;
          j = n;
          break;
        }
        tag += src.slice(j + 1, k);
        quoted = true;
        j = k + 1;
      } else if (ch === '\\') {
        tag += src[j + 1] ?? '';
        quoted = true;
        j += 2;
      } else if (ch === '$' && (src[j + 1] === "'" || src[j + 1] === '"')) {
        quoted = true;
        j++;
      } else {
        tag += ch;
        j++;
      }
    }
    if (!tag) bad = true;
    // DQ-37: a tag that holds `$`, a backquote, a parenthesis or an odd blank is not followed here
    const raw = src.slice(from, Math.min(j + 1, n));
    if (/[$`()]/.test(raw) || ODD_BLANK.test(raw)) bad = true;
    const doc = { tag, quoted, strip, body: null, dyn: false };
    docs.push(doc);
    pending.push(doc);
    return j;
  };
  // At a newline: the bodies of the here-documents opened on the line just ended.
  const bodies = () => {
    for (const doc of pending) {
      const lines = [];
      let closed = false;
      while (i < n) {
        tick(S);
        let k = src.indexOf('\n', i);
        let line = src.slice(i, k < 0 ? n : k);
        i = k < 0 ? n : k + 1;
        // DQ-37: in an unquoted-tag body bash joins a backslash-newline before it looks for the tag
        while (!doc.quoted && k >= 0 && oddTail(line)) {
          tick(S);
          k = src.indexOf('\n', i);
          line = line.slice(0, -1) + src.slice(i, k < 0 ? n : k);
          i = k < 0 ? n : k + 1;
        }
        const cmp = doc.strip ? line.replace(/^\t+/, '') : line;
        if (cmp === doc.tag) {
          closed = true;
          break;
        }
        lines.push(cmp);
      }
      if (!closed) {
        bad = true; // a here-document never closed
        continue;
      }
      doc.body = lines.join('\n');
      if (!doc.quoted) {
        doc.dyn = /\$[\w\x7b(@*#?!$-]|`/.test(doc.body);
        if (doc.dyn) nested.push(lexAt(doc.body, ps, 0, null, S, true));
      }
    }
    pending.length = 0;
  };
  // PowerShell here-string: @' ... '@ or @" ... "@ with the closing mark at a line start.
  const psHere = (j) => {
    const q = src[j + 1];
    const k = src.indexOf(`\n${q}@`, j + 2);
    if (k < 0) {
      bad = true;
      return n;
    }
    const w = word();
    w.q = true;
    const text = src.slice(j + 2, k).replace(/^[ \t]*\r?\n/, '').replace(/\r$/, '');
    if (q === '"' && /[$`]/.test(text)) {
      nested.push(lexAt(text, ps, 0, null, S, true));
      w.t += text;
      dynMark('opaque');
    } else w.t += text;
    return k + 3;
  };
  const hasCloseBracket = (j) => {
    for (let k = j + 1; k < n && k < j + 64; k++) {
      const ch = src[k];
      if (ch === ']') return true;
      if (/[ \t\n;&|<>()'"]/.test(ch)) return false;
    }
    return false;
  };
  // A redirection at i: the operator and its target word are not words of the command.
  const redirect = (j) => {
    if (cur && !cur.q && !cur.dyn && /^\d+$/.test(cur.t)) cur = null; // a file descriptor number
    else endWord();
    if (!ps && src.startsWith('<<<', j)) {
      redir = 'here';
      return j + 3;
    }
    if (!ps && src.startsWith('<<', j)) return heredoc(j);
    const c0 = src[j];
    let k = j;
    if (c0 === '&' || c0 === '*') k++;
    const op = src[k];
    k++;
    let dup = false;
    if (src[k] === '>' || src[k] === '|') k++;
    else if (src[k] === '&') {
      dup = true;
      k++;
    } else if (op === '<' && src[k] === '>') k++;
    if (dup && src[k] === '-') return k + 1;
    redir = op === '<' && c0 !== '&' ? (dup ? 'dup' : 'in') : op === '>' && !dup ? 'out' : 'drop';
    return k;
  };

  if (body) {
    dqScan(start, null, { t: '' });
    return { cmds, nested, end: n, bad };
  }

  while (i < n) {
    tick(S);
    const c = src[i];
    const top = cases.at(-1);
    if (c === esc) {
      if (src[i + 1] === '\n') i += 2;
      else if (src[i + 1] === '\r' && src[i + 2] === '\n') i += 3;
      else {
        const w = word();
        w.q = true;
        if (i + 1 < n) w.t += src[i + 1];
        i += 2;
      }
      continue;
    }
    if (c === "'") {
      i = single(i + 1);
      continue;
    }
    if (c === '"') {
      i = dquote(i + 1);
      continue;
    }
    if (c === '$') {
      if (ps && !cur && !words.length) {
        // PowerShell assignment: the value after `=` is a command of its own.
        const m = /^\$(?:\x7b[^\x7d\n]*\x7d|[\w:]+)(?:\[[^\]\n]*\])?\s*(?:[-+*/%]|\?\?)?=(?!=)/.exec(src.slice(i, i + 300));
        if (m) {
          words.push({ t: m[0], dyn: 'split', q: false, whole: false, psAssign: true });
          i += m[0].length;
          continue;
        }
      }
      const k = dollar(i, false);
      if (k !== i) {
        i = k;
        continue;
      }
    }
    if (c === '`' && !ps) {
      i = backticks(i + 1, 'split');
      continue;
    }
    if (ps && c === '@') {
      if (!cur && (src[i + 1] === "'" || src[i + 1] === '"') && /^[ \t]*\r?\n/.test(src.slice(i + 2, i + 40))) {
        i = psHere(i);
        continue;
      }
      if (src[i + 1] === '(') {
        i = substitution(i + 2, 'split');
        continue;
      }
      if (!cur && /\w/.test(src[i + 1] ?? '')) {
        let k = i + 1;
        while (k < n && /\w/.test(src[k])) k++;
        dynMark('split'); // splatting
        i = k;
        continue;
      }
    }
    if (ps && c === '(') {
      i = substitution(i + 1, 'split');
      continue;
    }
    if (ps && c === '<' && src[i + 1] === '#') {
      const k = src.indexOf('#>', i + 2);
      i = k < 0 ? n : k + 2;
      continue;
    }
    if (!ps && (c === '<' || c === '>') && src[i + 1] === '(') {
      i = procsub(i + 2);
      continue;
    }
    if (c === '<' || c === '>' || (c === '&' && src[i + 1] === '>') || (ps && c === '*' && src[i + 1] === '>' && !cur)) {
      i = redirect(i);
      continue;
    }
    if (c === '\n') {
      if (top === 'pat') endWord();
      else endCmd('\n');
      i++;
      bodies();
      continue;
    }
    if (c === ' ' || c === '\t') {
      endWord();
      i++;
      continue;
    }
    if (c === '#' && !cur) {
      const k = src.indexOf('\n', i);
      // DQ-39: a comment of the line itself (not of text read again) is noted once
      if (S.top && n === S.top.length && src === S.top) S.notes.set(i, src.slice(i, k < 0 ? n : k));
      i = k < 0 ? n : k;
      continue;
    }
    if (top === 'pat') {
      if (c === '(' && !cur && !words.length) {
        i++;
        continue;
      }
      if (c === '|' || c === ';') {
        endWord();
        i++;
        continue;
      }
      if (c === ')') {
        const open = cases.length;
        endWord();
        if (cases.length < open) continue; // `esac)`: the case closed; this `)` is read again below
        words = []; // a pattern is not a command
        cases[cases.length - 1] = 'body';
        i++;
        continue;
      }
    }
    if (c === ';') {
      if (src[i + 1] === ';' || src[i + 1] === '&') {
        const len = src[i + 1] === ';' && src[i + 2] === '&' ? 3 : 2;
        endCmd(';');
        if (cases.at(-1) === 'body') cases[cases.length - 1] = 'pat';
        i += len;
        continue;
      }
      endCmd(';');
      i++;
      continue;
    }
    if (c === '|') {
      if (src[i + 1] === '|') {
        endCmd('||');
        i += 2;
      } else {
        endCmd('|');
        i += src[i + 1] === '&' ? 2 : 1;
      }
      continue;
    }
    if (c === '&') {
      if (src[i + 1] === '&') {
        endCmd('&&');
        i += 2;
        continue;
      }
      if (ps && !cur && !words.length) {
        words.push({ t: '&', dyn: false, q: false, whole: false }); // the call operator
        i++;
        continue;
      }
      endCmd('&');
      i++;
      continue;
    }
    if (c === '(') {
      if (cur && !cur.q && !cur.dyn && /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=$/.test(cur.t)) {
        // An array assignment: its items are words, not a command; substitutions in them are read.
        const inner = lexAt(src, ps, i + 1, ')', S);
        for (const part of inner.nested) nested.push(part);
        dynMark('split');
        if (inner.end >= n) {
          bad = true;
          i = n;
        } else i = inner.end + 1;
        continue;
      }
      if (!cur && src[i + 1] === '(' && (cmdPos() || (words.length === 1 && words[0].t === 'for' && !words[0].q))) {
        const k = arith(i + 2);
        cur = null;
        if (k >= 0) {
          fresh = false; // DQ-42: `((...))` ran before what follows
          i = k;
          continue;
        }
      }
      endCmd('(');
      depth++;
      i++;
      continue;
    }
    if (c === ')') {
      if (depth === 0 && close === ')') break;
      if (depth > 0) depth--;
      endCmd(')');
      i++;
      continue;
    }
    if (ps && (c === '\x7b' || c === '\x7d')) {
      endCmd(c);
      i++;
      continue;
    }
    if (!ps) {
      if (c === '*' || c === '?') mark('split');
      else if (c === '[' && hasCloseBracket(i)) mark('split');
      else if (c === '\x7b' && i + 1 < n && /[^ \t\n]/.test(src[i + 1]) && src[i + 1] !== '\x7d') mark('split');
    }
    if (ODD_BLANK.test(c)) bad = true; // DQ-37: bash does not split on it, and a word holding it is not followed here
    word().t += c;
    i++;
  }
  endCmd('\n');
  if (pending.length) {
    // a here-document opened on the last line has no body and no end
    bad = true;
    pending.length = 0;
  }
  return { cmds, nested, end: Math.min(i, n), bad, first };
}

/** Split a command line into commands (see lexAt). */
export function lex(src, ps = false) {
  return lexAt(src, ps, 0, null, { deadline: Date.now() + BUDGET_MS, ticks: 0, memo: new Map(), chains: new WeakMap(), written: new Set() });
}

const isAssign = (w, ps) => {
  if (ps || w.psAssign) return false;
  const m = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/.exec(w.t);
  return !!m && !m[0].includes(MARK);
};
// The text after the last path separator, when no expansion sits in it.
const literalTail = (w) => {
  const p = Math.max(w.t.lastIndexOf('/'), w.t.lastIndexOf('\\'));
  const tail = w.t.slice(p + 1);
  return tail.includes(MARK) ? null : tail;
};
// DQ-34: one double-quoted word whose literal tail is a plain, not git-like program name.
const safeWhole = (w) => {
  if (!w.whole) return false;
  const tail = literalTail(w);
  return tail !== null && /^[\w.+-]+$/.test(tail) && !/^git/i.test(tail);
};
const gitLike = (w) => {
  if (!w.dyn) return !w.t.startsWith('-') && baseName(w.t) === 'git';
  const tail = literalTail(w);
  return tail !== null && baseName(tail) === 'git';
};
const blank = () => ({ words: [], sep: ';', here: [], docs: [], inFrom: null });

/** Words joined and read as a command line; a word not written out makes it 'unclear'. */
function runText(ws, ctx, ps) {
  if (ws.some((w) => w.dyn)) return 'unclear';
  return text(ws.map((w) => w.t).join(' '), ctx, ps);
}

/**
 * Where the command word is: after assignments, keywords and prefix commands (env, sudo, xargs...).
 * { k, words, fed, assigns, v, stop }: `fed` when xargs/parallel add words; `v` a verdict already
 * reached (env -S, flock -c); `stop` when the command runs no further words (for, case, env -S).
 */
function findHead(cmdWords, ctx) {
  let words = cmdWords;
  const st = { k: -1, words, fed: false, assigns: [], v: null, stop: false, call: false };
  let k = 0;
  const skipOpts = (from, valueOpts) => {
    let r = from;
    while (r < words.length) {
      const o = words[r];
      if (o.dyn) return r;
      if (o.t === '--') return r + 1;
      if (!o.t.startsWith('-') || o.t === '-') return r;
      r += valueOpts.has(o.t) ? 2 : 1;
    }
    return r;
  };
  outer: while (k < words.length) {
    tick(ctx.S);
    const w = words[k];
    if (w.psAssign || isAssign(w, ctx.ps)) {
      if (!w.psAssign) st.assigns.push(w);
      k++;
      continue;
    }
    if (w.dyn) break;
    const t = w.t;
    if (!w.q && KEYWORDS.has(t)) {
      k++;
      continue;
    }
    if (!w.q && t === 'function') {
      k += 2;
      continue;
    }
    if (!w.q && !ctx.ps && (t === 'for' || t === 'select' || t === 'case')) {
      st.stop = true;
      return st;
    }
    if (ctx.ps && (t === '.' || t === '&')) {
      st.call = true;
      k++;
      continue;
    }
    if (st.fed && FED_PREFIXES.has(baseName(t))) st.fedPrefix = true;
    switch (baseName(t)) {
      case 'env': {
        k++;
        while (k < words.length) {
          const o = words[k];
          if (isAssign(o, ctx.ps)) {
            st.assigns.push(o);
            k++;
            continue;
          }
          if (o.dyn) break;
          const ot = o.t;
          if (ot === '--') {
            k++;
            break;
          }
          const eq = ot.indexOf('=');
          const opt = eq < 0 ? ot : ot.slice(0, eq);
          if (opt.length >= 3 && '--split-string'.startsWith(opt)) {
            // env -S: the string is split into words and run. DQ-39: any prefix env accepts (`--s`, `--split=`)
            const sep = eq < 0;
            const first = sep ? words[k + 1] : { ...o, t: ot.slice(eq + 1) };
            st.v = first ? runText([first, ...words.slice(k + (sep ? 2 : 1))], ctx, false) : null;
            st.stop = true;
            return st;
          }
          if (!ot.startsWith('-')) break;
          if (/^-[^-]/.test(ot)) {
            // DQ-37: short flags written together (-vS, -iS, -iu NAME): read one by one
            let next = k + 1;
            let hasS = false;
            let split = null;
            for (let c = 1; c < ot.length; c++) {
              const f = ot[c];
              if (f === 'S') {
                hasS = true;
                split = ot.length > c + 1 ? { ...o, t: ot.slice(c + 1) } : words[k + 1];
                next = ot.length > c + 1 ? k + 1 : k + 2;
                break;
              }
              if ('uCPa'.includes(f)) {
                if (c === ot.length - 1) next = k + 2; // the value is the next word
                break;
              }
            }
            if (hasS) {
              st.v = split ? runText([split, ...words.slice(next)], ctx, false) : null;
              st.stop = true;
              return st;
            }
            k = next;
            continue;
          }
          k += ['--unset', '--chdir', '--argv0'].includes(ot) ? 2 : 1;
        }
        continue outer;
      }
      case 'command':
      case 'builtin':
      case 'nohup':
      case 'chronic':
      case 'unbuffer':
      case 'busybox':
      case 'setsid':
        k = skipOpts(k + 1, new Set());
        continue outer;
      case 'exec':
        k = skipOpts(k + 1, new Set(['-a']));
        continue outer;
      case 'time':
        k = skipOpts(k + 1, new Set(['-f', '-o', '--format', '--output']));
        continue outer;
      case 'sudo':
        k = skipOpts(k + 1, new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-U', '--user', '--group', '--close-from', '--chdir', '--host', '--prompt', '--role', '--type', '--command-timeout', '--other-user']));
        continue outer;
      case 'doas':
        k = skipOpts(k + 1, new Set(['-u', '-C']));
        continue outer;
      case 'nice':
        k = skipOpts(k + 1, new Set(['-n', '--adjustment']));
        continue outer;
      case 'ionice':
        k = skipOpts(k + 1, new Set(['-c', '-n', '-p', '-P', '-u', '--class', '--classdata', '--pid', '--pgid', '--uid']));
        continue outer;
      case 'stdbuf':
        k = skipOpts(k + 1, new Set(['-i', '-o', '-e']));
        continue outer;
      case 'caffeinate':
        k = skipOpts(k + 1, new Set(['-t', '-w']));
        continue outer;
      case 'timeout':
        k = skipOpts(k + 1, new Set(['-s', '-k', '--signal', '--kill-after']));
        if (k < words.length && !words[k].dyn) k++; // the duration
        continue outer;
      case 'xargs': {
        k++;
        st.fed = true;
        let repl = null;
        while (k < words.length) {
          const o = words[k];
          if (o.dyn) break;
          const ot = o.t;
          if (ot === '--') {
            k++;
            break;
          }
          if (!ot.startsWith('-') || ot === '-') break;
          if (ot === '-I') {
            repl = words[k + 1]?.t || '\x7b\x7d';
            k += 2;
          } else if (ot.startsWith('-I')) {
            repl = ot.slice(2);
            k++;
          } else if (ot === '-i' || ot === '--replace') {
            repl = '\x7b\x7d';
            k++;
          } else if (ot.startsWith('-i')) {
            repl = ot.slice(2);
            k++;
          } else if (ot.startsWith('--replace=')) {
            repl = ot.slice(10) || '\x7b\x7d';
            k++;
          } else k += ['-a', '-d', '-E', '-L', '-n', '-P', '-s', '--arg-file', '--delimiter', '--eof', '--max-lines', '--max-args', '--max-procs', '--max-chars', '--process-slot-var'].includes(ot) ? 2 : 1;
        }
        if (repl) {
          const from = k;
          words = words.map((x, r) => (r >= from && !x.dyn && x.t.includes(repl) ? { ...x, t: x.t + MARK, dyn: 'split' } : x));
        }
        continue outer;
      }
      case 'parallel': {
        // The words after its options (and after `:::`) are run as a command line.
        const from = skipOpts(k + 1, new Set(['-j', '-P', '-S', '-N', '-n', '-L', '-a', '-C', '-d', '-I', '-E', '--jobs', '--sshlogin', '--arg-file', '--colsep', '--delimiter', '--joblog', '--results', '--tmpdir', '--timeout', '--workdir', '--env']));
        const rest = words.slice(from).filter((x) => x.dyn || (x.t !== ':::' && x.t !== '::::' && x.t !== ':::+'));
        st.v = runText(rest, { ...ctx, fed: true }, false);
        st.stop = true;
        return st;
      }
      case 'flock': {
        k++;
        let file = false;
        while (k < words.length) {
          const o = words[k];
          if (o.dyn) break;
          const ot = o.t;
          if (ot === '-c' || ot === '--command') {
            const x = words[k + 1];
            st.v = x ? (x.dyn ? 'unclear' : text(x.t, ctx, false)) : null;
            st.stop = true;
            return st;
          }
          if (ot === '--') {
            k++;
            break;
          }
          if (ot.startsWith('-')) {
            k += ['-E', '-w', '--timeout', '--conflict-exit-code', '--wait'].includes(ot) ? 2 : 1;
            continue;
          }
          if (file) break;
          file = true; // the lock file
          k++;
        }
        continue outer;
      }
      default:
        break outer;
    }
  }
  st.k = k < words.length ? k : -1;
  // `xargs env`, `xargs nice`: the command comes from the fed words
  if (st.k < 0 && st.fedPrefix) st.v = worse(st.v, 'unclear');
  st.words = words;
  if (ctx.fed) st.fed = true;
  return st;
}

/** S3: values git or ssh run as a command line, set on the command or exported. */
function s3(st, ctx) {
  let v = null;
  const list = [...st.assigns];
  if (st.k >= 0) {
    const h = st.words[st.k];
    if (!h.dyn && DECLARE.has(h.t)) for (const w of st.words.slice(st.k + 1)) if (isAssign(w, ctx.ps)) list.push(w);
  }
  for (const w of list) {
    const eq = w.t.indexOf('=');
    const name = w.t.slice(0, eq).replace(/\+$/, '').replace(/\[.*$/, '');
    if (STARTUP_FILE_VARS.has(name)) {
      // DQ-37: a file a shell runs at start; the reader reads no file
      const val = w.t.slice(eq + 1);
      if (w.dyn || (val !== '' && val !== '/dev/null')) v = worse(v, 'unclear');
      continue;
    }
    if (GIT_CONFIG_ENV.test(name)) {
      if (ctx.lineHasGit) v = worse(v, 'unclear');
      continue;
    }
    if (!S3_VARS.has(name)) continue;
    if (w.dyn) {
      if (ctx.lineHasGit) v = worse(v, 'unclear');
      continue;
    }
    v = worse(v, text(w.t.slice(eq + 1), ctx, false));
  }
  return v;
}

/**
 * The options between git and its subcommand, read right to left once per command so each git word
 * costs O(1): for a start index j, `sub[j]` is where the subcommand is, `unc` an option that makes it
 * unclear, `els` another repository (-C, --git-dir), `spl` an option value that may split, `v` what
 * `-c` run keys run.
 */
function chainOf(words, ctx) {
  const memo = ctx.S.chains;
  if (memo.has(words)) return memo.get(words);
  const n = words.length;
  const sub = new Int32Array(n + 1).fill(n);
  const unc = new Uint8Array(n + 1);
  const els = new Uint8Array(n + 1);
  const spl = new Uint8Array(n + 1);
  const v = new Array(n + 1).fill(null);
  for (let j = n - 1; j >= 0; j--) {
    tick(ctx.S);
    const o = words[j];
    const t = o.t;
    if (!t.startsWith('-') || t === '-') {
      sub[j] = j;
      continue;
    }
    if (t === '--') {
      sub[j] = j + 1;
      continue;
    }
    let nx = j + 1;
    let lu = o.dyn === 'split' ? 1 : 0;
    let le = 0;
    let ls = 0;
    let lv = null;
    if (GIT_OPTION_WITH_VALUE.has(t)) {
      const val = words[j + 1];
      nx = j + 2;
      if (val) {
        if (val.dyn === 'split') ls = 1;
        if (t === '-c') {
          if (val.dyn) lu = 1;
          else {
            const eq = val.t.indexOf('=');
            const key = (eq < 0 ? val.t : val.t.slice(0, eq)).toLowerCase();
            if (key.startsWith('alias.')) lu = 1;
            else if (RUN_KEY.test(key) && eq >= 0) lv = text(val.t.slice(eq + 1).replace(/^!/, ''), ctx, false);
          }
        } else if (t === '--config-env') {
          if (val.dyn || /^alias\./i.test(val.t) || RUN_KEY.test(val.t.split('=')[0])) lu = 1;
        } else if (t === '-C' || t === '--git-dir') le = 1;
      }
    } else if (/^--config-env=/i.test(t)) {
      const kv = t.slice(13);
      if (o.dyn || /^alias\./i.test(kv) || RUN_KEY.test(kv.split('=')[0])) lu = 1;
    } else if (/^--git-dir=/.test(t)) le = 1;
    if (nx < n) {
      sub[j] = sub[nx];
      unc[j] = lu | unc[nx];
      els[j] = le | els[nx];
      spl[j] = ls | spl[nx];
      v[j] = worse(lv, v[nx]);
    } else {
      sub[j] = n;
      unc[j] = lu;
      els[j] = le;
      spl[j] = ls;
      v[j] = lv;
    }
  }
  const ch = { sub, unc, els, spl, v };
  memo.set(words, ch);
  return ch;
}

/** `git config <run key> <value>`: the value is a command line git will run. */
function gitConfigRun(words, s, ctx) {
  for (let r = s + 1; r < words.length; r++) {
    tick(ctx.S);
    const o = words[r];
    if (!o.dyn && RUN_KEY.test(o.t)) {
      const val = words[r + 1];
      if (!val) return null;
      return val.dyn ? 'unclear' : text(val.t.replace(/^!/, ''), ctx, false);
    }
  }
  return null;
}

/** A git alias of that name: what its expansion runs. */
function aliasVerdict(name, ctx, elsewhere) {
  const memo = ctx.S.memo;
  const seen = memo.get(name);
  if (seen) return !seen.found && elsewhere ? 'unclear' : seen.v;
  if (memo.size >= MAX_ALIASES) return 'unclear';
  memo.set(name, { found: true, v: 'unclear' }); // while it expands: an alias that comes back to itself
  let value = null;
  try {
    value = ctx.resolveAlias ? ctx.resolveAlias(name) : null;
  } catch {
    return 'unclear'; // DQ-41: the aliases could not be read, so this name may be one that pushes (the note above stands)
  }
  if (typeof value !== 'string' || !value.trim()) {
    memo.set(name, { found: false, v: null });
    return elsewhere ? 'unclear' : null;
  }
  if (ctx.depth >= MAX_DEPTH || value.length > MAX_LENGTH) return 'unclear';
  const a = value.trim();
  const r = a.startsWith('!') ? text(a.slice(1), ctx, false) : text(`git ${a}`, ctx, false);
  memo.set(name, { found: true, v: r });
  return r;
}

/** Edit distance (a swap of two neighbours counts one), stopped early past `max`. */
function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const rows = [];
  for (let x = 0; x <= a.length; x++) {
    rows.push(new Array(b.length + 1).fill(0));
    rows[x][0] = x;
  }
  for (let y = 0; y <= b.length; y++) rows[0][y] = y;
  for (let x = 1; x <= a.length; x++) {
    for (let y = 1; y <= b.length; y++) {
      const cost = a[x - 1] === b[y - 1] ? 0 : 1;
      let d = Math.min(rows[x - 1][y] + 1, rows[x][y - 1] + 1, rows[x - 1][y - 1] + cost);
      if (x > 1 && y > 1 && a[x - 1] === b[y - 2] && a[x - 2] === b[y - 1]) d = Math.min(d, rows[x - 2][y - 2] + 1);
      rows[x][y] = d;
    }
  }
  return rows[a.length][b.length];
}
/** DQ-37: git's help.autocorrect may run a mistyped name as push: within two edits, or the start of one. */
const nearPush = (name) => name.length <= 20 && [...PUSH_COMMANDS].some((p) => p.startsWith(name) || editDistance(name, p, 2) <= 2);

/** git at words[k]: does it push? */
function gitAnalysis(words, k, ctx, st) {
  const n = words.length;
  let s = n;
  let v = null;
  let els = false;
  let spl = false;
  if (k + 1 < n) {
    const ch = chainOf(words, ctx);
    s = ch.sub[k + 1];
    if (ch.unc[k + 1]) return 'unclear';
    els = !!ch.els[k + 1];
    spl = !!ch.spl[k + 1];
    v = ch.v[k + 1];
    if (v === 'push') return v;
  }
  const fed = !!st?.fed;
  if (s >= n) return worse(v, fed || spl ? 'unclear' : null);
  const sub = words[s];
  if (sub.dyn) return 'unclear';
  let name = sub.t.toLowerCase();
  if (ctx.ps) name = name.split(',')[0];
  if (PUSH_COMMANDS.has(name)) return 'push';
  if (ctx.extLine) return 'unclear'; // an ext:: transport runs a command line
  if (name === 'for-each-repo') {
    // runs `git <rest>` in each configured repository
    const rest = [];
    for (let r = s + 1; r < n; r++) {
      const o = words[r];
      if (!o.dyn && o.t === '--config') r++;
      else if (o.dyn || !o.t.startsWith('--config=')) rest.push(o);
    }
    return worse(v, rest.length ? gitAnalysis([words[k], ...rest], 0, ctx, st) : null);
  }
  if (name === 'lfs' || name === 'subtree') {
    // push only when push is their own subcommand, written out
    let own = null;
    for (let r = s + 1; r < n; r++) {
      tick(ctx.S);
      const o = words[r];
      if (!o.dyn && ['-P', '--prefix', '-m', '--message'].includes(o.t)) {
        r++;
        continue;
      }
      if (o.t.startsWith('-')) continue;
      own = o.dyn ? 'unclear' : o.t.toLowerCase() === 'push' ? 'push' : null;
      break;
    }
    v = worse(v, own);
    if (v === 'push') return v;
    // DQ-42: where git-lfs or git-subtree is not installed, git runs alias.lfs / alias.subtree: read below
  }
  if (GIT_TEXT_ARGS.has(name)) {
    let dyn = false;
    let runs = false;
    for (let r = s + 1; r < n; r++) {
      tick(ctx.S);
      const o = words[r];
      if (/^(?:foreach|run|-x|--exec|--extcmd|--[\w-]*filter)(?:=|$)/.test(o.t)) runs = true;
      if (o.dyn) {
        dyn = true;
        continue;
      }
      const t = o.t.replace(/^--[\w-]+=/, '');
      if (/[\s;&|<>()$`]/.test(t)) v = worse(v, text(t, ctx, ctx.ps));
      if (v === 'push') return v;
    }
    if (dyn && runs) v = worse(v, 'unclear');
  }
  const builtin = GIT_BUILTINS.has(name);
  if (fed && !builtin) return 'unclear';
  if (name.includes('\x7b')) return 'unclear';
  if (builtin) return name === 'config' ? worse(v, gitConfigRun(words, s, ctx)) : v;
  if (ctx.configLine) return 'unclear';
  // DQ-42: every name that is not built in is looked up, whatever its characters (git accepts
  // `alias.a+b.c`, `[alias "a b"] c`). The read answers only for git written first on the line
  // (`ctx.leadWords`): anywhere else an earlier part of the line may have changed which aliases
  // apply (cd, a write, another shell), so it is unclear unless the read shows a push.
  v = worse(v, aliasVerdict(name, ctx, els));
  if (v !== 'push' && !(k === 0 && words === ctx.leadWords)) return 'unclear';
  // DQ-37: not git's own and no alias: a near miss of push may be autocorrected into one
  if (v !== 'push' && !ctx.S.memo.get(name)?.found && nearPush(name)) return 'unclear';
  return v;
}

/** What a command's stdin holds: text, 'unclear', or null when it has none known. */
function stdinText(cmd, tree, idx, ctx) {
  const parts = [];
  for (const h of cmd.here) {
    if (h.dyn) return 'unclear';
    parts.push(h.t);
  }
  for (const d of cmd.docs) {
    if (d.body === null || (!d.quoted && d.dyn)) return 'unclear';
    parts.push(d.body);
  }
  if (cmd.inFrom) {
    const f = cmd.inFrom;
    if (f.proc) {
      const p = producerText(f.proc, ctx);
      if (p === 'unclear') return p;
      parts.push(p);
    } else if (f.dyn) return 'unclear';
  }
  if (parts.length) return parts.join('\n');
  if (cmd.inFrom) return null; // a file: a named limit
  if (idx > 0 && tree.cmds[idx - 1].sep === '|') return feederText(tree, idx - 1, ctx);
  return ctx.inherit ? ctx.inherit() : null; // text run by eval, sh -c...: the runner's own stdin
}

/** The output of a plain literal echo / printf (or cat of known text) at tree.cmds[j], else 'unclear'. */
function feederText(tree, j, ctx) {
  const c = tree.cmds[j];
  const st = findHead(c.words, ctx);
  if (st.stop || st.k < 0 || st.v) return 'unclear';
  const ws = st.words;
  const h = ws[st.k];
  if (h.dyn) return 'unclear';
  const name = baseName(h.t);
  const args = ws.slice(st.k + 1);
  if (args.some((w) => w.dyn)) return 'unclear';
  if (name === 'echo' || name === 'write-output' || name === 'write-host' || name === 'write') {
    let a = 0;
    if (name === 'echo') while (a < args.length && /^-[neE]+$/.test(args[a].t)) a++;
    const rest = args.slice(a).map((w) => w.t);
    if (rest.some((t) => t.includes('\\'))) return 'unclear';
    return rest.join(' ');
  }
  if (name === 'printf') return printfText(args, ctx);
  if (name === 'cat') {
    if (args.some((w) => w.t !== '-')) return 'unclear';
    const s = stdinText(c, tree, j, ctx);
    return s === null ? '' : s;
  }
  if (ctx.ps && st.k === ws.length - 1 && h.q) return h.t; // a lone string
  return 'unclear';
}

function printfText(args, ctx) {
  let a = 0;
  if (args[0]?.t === '--') a = 1;
  if (!args[a] || args[a].t.startsWith('-')) return 'unclear';
  const fmt = args[a].t;
  const vals = args.slice(a + 1).map((w) => w.t);
  let out = '';
  let vi = 0;
  let rounds = 0;
  do {
    for (let p = 0; p < fmt.length; p++) {
      tick(ctx.S);
      if (out.length > MAX_LENGTH) return 'unclear'; // DQ-37: not built past the maximum length
      const ch = fmt[p];
      if (ch === '\\') {
        const e = fmt[++p];
        if (e === 'n') out += '\n';
        else if (e === 't') out += '\t';
        else if (e === '\\') out += '\\';
        else return 'unclear';
      } else if (ch === '%') {
        const e = fmt[++p];
        if (e === '%') out += '%';
        else if (e === 's') out += vals[vi++] ?? '';
        else return 'unclear';
      } else out += ch;
    }
    if (++rounds > 1000 || out.length > MAX_LENGTH) return 'unclear';
  } while (vi < vals.length && fmt.includes('%s'));
  return out;
}

/** What a process substitution writes, when it is one plain literal echo / printf. */
function producerText(inner, ctx) {
  if (inner.bad || inner.cmds.length !== 1 || inner.nested.length) return 'unclear';
  return feederText(inner, 0, ctx);
}

function readStdin(cmd, tree, idx, ctx, ps) {
  const s = stdinText(cmd, tree, idx, ctx);
  if (s === null || s === 'unclear') return s;
  return text(s, ctx, ps);
}

/** A script file a shell or `source` runs: stdin, another descriptor, a file this line writes, or a named limit. */
function scriptPath(path, cmd, tree, idx, ctx) {
  if (STDIN_PATHS.has(path)) return readStdin(cmd, tree, idx, ctx, false);
  if (/^\/(?:dev\/fd|proc\/(?:self|\d+)\/fd)\//.test(path)) return 'unclear';
  if (ctx.S.written.has(path.replace(/^\.\//, ''))) return 'unclear'; // written on this line: its text is not read here
  return null; // a script file: a named limit
}

/** sh / bash / pwsh / cmd ... at words[k]. */
function shellRunner(words, k, name, cmd, tree, idx, ctx, st, atHead) {
  const n = words.length;
  if (name === 'cmd') {
    for (let r = k + 1; r < n; r++) {
      const o = words[r];
      if (o.dyn) return 'unclear';
      if (/^\/[ck]$/i.test(o.t)) {
        const rest = words.slice(r + 1);
        if (rest.some((w) => w.dyn)) return 'unclear';
        const s = rest.map((w) => w.t).join(' ');
        return /%[^%\s]*%|\^|![\w]+!/.test(s) ? 'unclear' : text(s, ctx, true);
      }
      if (!o.t.startsWith('/')) break;
    }
    return atHead ? readStdin(cmd, tree, idx, ctx, false) : null;
  }
  if (name === 'pwsh' || name === 'powershell') {
    for (let r = k + 1; r < n; r++) {
      const o = words[r];
      if (o.dyn) return 'unclear';
      const t = o.t.toLowerCase();
      if (/^[-/]./.test(t)) {
        const opt = t.slice(1);
        if ('command'.startsWith(opt)) {
          const rest = words.slice(r + 1);
          if (!rest.length) return null;
          if (rest.length === 1 && rest[0].t === '-' && !rest[0].dyn) return readStdin(cmd, tree, idx, ctx, true);
          return runText(rest, ctx, true);
        }
        if (opt === 'e' || opt === 'ec' || opt.startsWith('en')) return 'unclear'; // -EncodedCommand
        if (opt === 'f' || (opt.startsWith('fi') && 'file'.startsWith(opt))) return null; // a script
        if (PS_VALUE_OPTS.has(opt)) r++;
        continue;
      }
      return runText(words.slice(r), ctx, true);
    }
    return atHead ? readStdin(cmd, tree, idx, ctx, true) : null;
  }
  let cflag = false;
  let stdin = false;
  let r = k + 1;
  for (; r < n; r++) {
    const o = words[r];
    if (o.dyn) break;
    const t = o.t;
    if (t === '--') {
      r++;
      break;
    }
    if (t === '-') {
      stdin = true;
      r++;
      break;
    }
    if (t === '--command') {
      cflag = true;
      continue;
    }
    if (t.startsWith('--command=')) return text(t.slice(10), ctx, false);
    if (t.startsWith('--')) {
      if (t === '--rcfile' || t === '--init-file') r++;
      continue;
    }
    if (/^[-+][A-Za-z]+$/.test(t)) {
      if (t[0] === '-' && t.includes('c')) cflag = true;
      if (t[0] === '-' && t.includes('s')) stdin = true;
      if (/[oO]/.test(t)) r++; // -o option
      continue;
    }
    break;
  }
  if (cflag) {
    const x = words[r];
    if (!x) return st?.fed && atHead ? 'unclear' : null; // xargs hands it the text
    return x.dyn ? 'unclear' : text(x.t, ctx, false);
  }
  if (!atHead) return null;
  if (st?.fed) return 'unclear'; // xargs hands it words it reads as scripts or text
  if (stdin || r >= n) return readStdin(cmd, tree, idx, ctx, false);
  const script = words[r];
  if (script.proc) {
    const p = producerText(script.proc, ctx);
    return p === 'unclear' ? p : text(p, ctx, false);
  }
  if (script.dyn) return safeWhole(script) ? null : 'unclear';
  return scriptPath(script.t, cmd, tree, idx, ctx);
}

/** script -c / su -c / runuser -c: the value is a command line. */
function dashC(words, k, ctx) {
  for (let r = k + 1; r < words.length; r++) {
    const o = words[r];
    const t = o.t;
    if (t.startsWith('--command=')) return o.dyn ? 'unclear' : text(t.slice(10), ctx, false);
    if (o.dyn) continue;
    if (t === '-c' || t === '--command' || /^-[A-Za-z]*c[A-Za-z]*$/.test(t)) {
      const x = words[r + 1];
      if (!x) return null;
      return x.dyn ? 'unclear' : text(x.t, ctx, false);
    }
  }
  return null;
}

/**
 * DQ-39: `script` with no -c / --command runs a shell on its input: a shell with no -c text (FN-4).
 * `script --help` and `script -V` run nothing.
 */
function scriptRunner(words, k, cmd, tree, idx, ctx, st) {
  const opts = words.slice(k + 1).filter((o) => !o.dyn);
  if (opts.some((o) => o.t === '-c' || o.t === '--command' || o.t.startsWith('--command=') || /^-[A-Za-z]*c[A-Za-z]*$/.test(o.t))) return dashC(words, k, ctx);
  if (opts.some((o) => ['--help', '-h', '-V', '--version'].includes(o.t))) return null;
  if (st?.fed) return 'unclear'; // xargs hands it words
  return readStdin(cmd, tree, idx, ctx, false);
}

/** PowerShell Start-Process: the program and its argument list, read as a command line. */
function startProcess(words, k, ctx) {
  let file = null;
  let args = [];
  const pos = [];
  for (let r = k + 1; r < words.length; r++) {
    const o = words[r];
    const t = o.t.toLowerCase();
    if (!o.dyn && /^-\w/.test(t)) {
      const p = t.slice(1);
      if (PS_SWITCHES.has(p)) continue;
      const val = words[++r];
      if (!val) break;
      if (p === 'path' || p === 'filepath' || p === 'fp' || ('filepath'.startsWith(p) && p.length > 1)) file = val;
      else if (p === 'args' || ('argumentlist'.startsWith(p) && p.length > 1)) args.push(val);
      continue;
    }
    pos.push(o);
  }
  if (!file) file = pos.shift();
  if (!args.length) args = pos;
  if (!file) return null;
  const all = [file, ...args];
  if (all.some((w) => w.dyn)) return 'unclear';
  return text(all.map((w) => w.t.replace(/,/g, ' ')).join(' '), ctx, true);
}

/** Interpreter code that spells git and push in plain words (DQ-33 addition). */
function interpreter(words, k, cmd, tree, idx, ctx) {
  const hit = (s) => (/\bgit\b/i.test(s) && /\b(?:push|send-pack|http-push)\b/i.test(s)) || /git-(?:push|send-pack|http-push)/i.test(s);
  if (hit(words.slice(k + 1).map((w) => w.t).join(' '))) return 'unclear';
  const s = stdinText(cmd, tree, idx, ctx);
  if (s === 'unclear') return ctx.lineHasGit ? 'unclear' : null;
  return typeof s === 'string' && hit(s) ? 'unclear' : null;
}

/** find -exec / -execdir / -ok / -okdir: each runs the words up to `;` or `+`. */
function findExec(words, k, ctx) {
  let v = null;
  for (let r = k + 1; r < words.length; r++) {
    const o = words[r];
    if (o.dyn || !/^-(?:exec|execdir|ok|okdir)$/.test(o.t)) continue;
    let e = r + 1;
    while (e < words.length && !(!words[e].dyn && (words[e].t === ';' || words[e].t === '+'))) e++;
    const part = words.slice(r + 1, e).map((w) => (w.t.includes('\x7b\x7d') ? { ...w, t: w.t + MARK, dyn: 'split' } : w));
    v = worse(v, simple({ ...blank(), words: part }, { cmds: [] }, 0, ctx));
    if (v === 'push') return v;
    r = e;
  }
  return v;
}

/** The command word at st.k: what running it does. */
function headVerdict(st, cmd, tree, idx, ctx) {
  const words = st.words;
  const k = st.k;
  const w = words[k];
  let name = null;
  if (w.dyn) {
    const tail = literalTail(w);
    if (tail !== null) {
      const b = baseName(tail);
      if (b === 'git') return gitAnalysis(words, k, ctx, st);
      if (GIT_DASH_PUSH.has(b)) return 'push';
      if (safeWhole(w)) name = b;
    }
    if (!name) {
      if (ctx.ps && !st.call && w.t === MARK && k === words.length - 1) return null; // a lone PowerShell variable writes its value
      return 'unclear';
    }
  } else {
    if (ctx.ps && w.t.startsWith('[')) return 'unclear'; // an expression, not a command word
    name = baseName(w.t);
  }
  if (name === 'git') return gitAnalysis(words, k, ctx, st);
  if (GIT_DASH_PUSH.has(name)) return 'push';
  if (MENTION.has(name)) return null;
  if (SHELLS.has(name)) return shellRunner(words, k, name, cmd, tree, idx, ctx, st, true);
  if (TEXT_RUNNERS.has(name)) return runText(words.slice(k + 1), ctx, false);
  if (PS_TEXT_RUNNERS.has(name)) {
    const args = words.slice(k + 1);
    return args.length ? runText(args, ctx, true) : readStdin(cmd, tree, idx, ctx, true);
  }
  if (!ctx.ps && (name === 'source' || name === '.')) {
    const a = words[k + 1];
    if (!a) return null;
    if (a.proc) {
      const p = producerText(a.proc, ctx);
      return p === 'unclear' ? p : text(p, ctx, false);
    }
    if (a.dyn) return safeWhole(a) ? null : 'unclear';
    return scriptPath(a.t, cmd, tree, idx, ctx);
  }
  if (name === 'script') return scriptRunner(words, k, cmd, tree, idx, ctx, st);
  if (DASH_C_RUNNERS.has(name)) return dashC(words, k, ctx);
  if (START_PROCESS.has(name)) return startProcess(words, k, ctx);
  if (INTERPRETERS.has(name)) return interpreter(words, k, cmd, tree, idx, ctx);
  if (name === 'find') return findExec(words, k, ctx);
  return null;
}

/**
 * Words after the command word: git written at any position (unknown wrappers: `strace git push`),
 * a shell given -c text, and a word not written out followed by a literal push.
 */
function anyScan(words, k, cmd, tree, idx, ctx, st) {
  const n = words.length;
  const nextPlain = new Int32Array(n + 1).fill(n);
  for (let j = n - 1; j > k; j--) nextPlain[j] = words[j].t.startsWith('-') ? nextPlain[j + 1] : j;
  const head = words[k];
  const named = !head.dyn && NAME_ARGS.has(baseName(head.t)); // grep bash, which sh: a name, not run
  let tail = false;
  let v = null;
  for (let j = k + 1; j < n; j++) {
    tick(ctx.S);
    const w = words[j];
    if (gitLike(w)) v = worse(v, gitAnalysis(words, j, ctx, st));
    else if (w.dyn) {
      const s = nextPlain[j + 1];
      if (s < n && !words[s].dyn && PUSH_COMMANDS.has(words[s].t.toLowerCase())) v = worse(v, 'unclear');
    } else {
      const b = baseName(w.t);
      if (GIT_DASH_PUSH.has(b)) v = worse(v, 'unclear');
      else if (!tail && (SHELLS.has(b) || b === 'xargs' || b === 'parallel' || b === 'script') && !named) {
        // DQ-37: behind a wrapper the reader does not know (chrt, taskset, strace...): read the rest
        // as a command of its own, with this command's stdin. Once per scan, a few wrappers deep.
        tail = true;
        const rest = { ...cmd, words: words.slice(j) };
        const tails = (ctx.tails ?? 0) + 1;
        v = worse(v, tails > 4 ? 'unclear' : simple(rest, { cmds: [...tree.cmds.slice(0, idx), rest] }, idx, { ...ctx, tails }));
      } else if (SHELLS.has(b) && words[j + 1] && /^[-/]/.test(words[j + 1].t)) v = worse(v, shellRunner(words, j, b, cmd, tree, idx, ctx, st, false));
    }
    if (v === 'push') return v;
  }
  return v;
}

/** One simple command. */
function simple(cmd, tree, idx, ctx) {
  const st = findHead(cmd.words, ctx);
  let v = worse(st.v, s3(st, ctx));
  if (v === 'push') return v;
  // DQ-39: PS4, BASH_ENV and their kin set by a word (`printf -v PS4`, `read PS4`, `declare -n r=PS4`)
  if (!ctx.ps && cmd.words.some((w) => shellVarWord(w.t))) v = worse(v, 'unclear');
  const first = cmd.words.find((w) => !isAssign(w, ctx.ps));
  // DQ-37: `exec > >(sh)`: the rest of the line feeds a process substitution
  if (cmd.procRedir && first && !first.q && !first.dyn && first.t === 'exec') v = worse(v, 'unclear');
  if (st.stop || st.k < 0) return v;
  const h = st.words[st.k];
  // DQ-37: `hash -p <path> <name>` makes any name run any program
  if (!h.dyn && baseName(h.t) === 'hash' && st.words.slice(st.k + 1).some((w) => w.dyn || /^-[A-Za-z]*p/.test(w.t))) return worse(v, 'unclear');
  // DQ-42: git written as the first word of the line's first command, at the top level: the only
  // place the alias read (taken where the line starts) answers for a subcommand that is not built in.
  const leadWords = cmd === ctx.first && st.k === 0 && st.words === cmd.words && !st.fed ? cmd.words : null;
  v = worse(v, headVerdict(st, cmd, tree, idx, { ...ctx, inherit: () => stdinText(cmd, tree, idx, ctx), leadWords }));
  if (v === 'push') return v;
  const head = st.words[st.k];
  if (head.dyn || (!MENTION.has(baseName(head.t)) && head.t !== 'alias')) v = worse(v, anyScan(st.words, st.k, cmd, tree, idx, ctx, st));
  return v;
}

/** One command of a tree: same-line shell aliases first (S4), then the simple command. */
function command(tree, idx, ctx) {
  const cmd = tree.cmds[idx];
  const words = cmd.words;
  let k = 0;
  while (k < words.length && isAssign(words[k], ctx.ps)) k++;
  const head = words[k];
  if (!head || head.dyn || head.q || ctx.ps) return simple(cmd, tree, idx, ctx);
  const aliases = ctx.aliases;
  if (head.t === 'alias') {
    for (const w of words.slice(k + 1)) {
      const m = /^([^=\s]+)=([\s\S]*)$/.exec(w.t);
      if (m) aliases.set(m[1], w.dyn ? null : m[2]);
    }
    return null;
  }
  if (!aliases.has(head.t)) return simple(cmd, tree, idx, ctx);
  const value = aliases.get(head.t);
  if (value === null) return 'unclear';
  const inner = lexAt(value, false, 0, null, ctx.S);
  if (inner.bad) return 'unclear';
  const last = inner.cmds.at(-1);
  const lastHead = last?.words.find((w) => !isAssign(w, false));
  if (lastHead && !lastHead.dyn && !lastHead.q && aliases.has(lastHead.t)) return 'unclear'; // a second expansion
  const next = words[k + 1];
  if (/\s$/.test(value) && next && !next.dyn && !next.q && aliases.has(next.t)) return 'unclear';
  let v = tree_({ cmds: inner.cmds.slice(0, -1), nested: inner.nested, bad: false }, ctx);
  if (v === 'push') return v;
  const merged = { ...cmd, words: [...words.slice(0, k), ...(last?.words ?? []), ...words.slice(k + 1)] };
  v = worse(v, simple(merged, { cmds: [...tree.cmds.slice(0, idx), merged] }, idx, ctx));
  return v;
}

/** What a read command line runs: its commands, then what its substitutions run. */
function tree_(t, ctx) {
  let v = t.bad ? 'unclear' : null;
  const c = { ...ctx, aliases: new Map(ctx.aliases ?? []) };
  // `{ ...; } <<< text`, `( ... ) < file`, `done <<EOF`: a group's stdin reaches every command in it.
  // Not matched to its group: any command of this tree that reads stdin may read it.
  const group = t.cmds.findIndex((x, j) => (x.here.length || x.docs.length || x.inFrom) && x.words.every((w) => !w.q && !w.dyn && GROUP_END.has(w.t)) && (x.words.length || (j > 0 && t.cmds[j - 1].sep === ')')));
  if (group >= 0) {
    const outer = ctx.inherit;
    c.inherit = () => stdinText(t.cmds[group], { cmds: [] }, 0, { ...ctx, inherit: outer });
  }
  for (let idx = 0; idx < t.cmds.length; idx++) {
    tick(ctx.S);
    v = worse(v, command(t, idx, c));
    if (v === 'push') return v;
  }
  for (const part of t.nested) {
    v = worse(v, tree_(part, part.proc ? { ...c, inherit: unknownStdin } : c));
    if (v === 'push') return v;
  }
  return v;
}
/**
 * DQ-37: text that holds a substitution inside a subscript's square brackets (`a[$(cmd)]`,
 * `a[\`cmd\`]`), however it is quoted: from the substitution to the closing bracket. One pass.
 */
function subscriptSubs(src, S) {
  const found = [];
  let open = -1; // a `[` after a name character
  let from = -1; // the first substitution after it
  for (let j = 0; j < src.length; j++) {
    tick(S);
    const ch = src[j];
    if (ch === '[') {
      open = j > 0 && (/\w/.test(src[j - 1]) || src[j - 1] === '$') ? j : -1; // DQ-39: `$[` too
      from = -1;
    } else if (ch === ']') {
      if (open >= 0 && from >= 0) found.push(src.slice(from, j));
      open = -1;
      from = -1;
    } else if (open >= 0 && from < 0 && (ch === '`' || (ch === '$' && src[j + 1] === '('))) from = j;
  }
  return found;
}

/**
 * DQ-39: the subscript substitutions held in the arguments of awk, sed, grep or rg written as the
 * first word of a command, counted by text: their own program text, never handed to the shell.
 */
function ownTextSubs(top, S) {
  const own = new Map();
  const todo = [top];
  while (todo.length) {
    const t = todo.pop();
    for (const c of t.cmds) {
      const h = c.words[0];
      if (!h || h.dyn || !OWN_TEXT.has(baseName(h.t))) continue;
      for (const w of c.words.slice(1)) for (const s of subscriptSubs(w.t, S)) own.set(s, (own.get(s) ?? 0) + 1);
    }
    for (const part of t.nested) todo.push(part);
  }
  return own;
}

/** DQ-37: stdin inside a process substitution or under coproc: not known. */
function unknownStdin() {
  return 'unclear';
}

/** A command line as text. */
function text(src, ctx, ps = ctx.ps) {
  if (ctx.depth >= MAX_DEPTH) return 'unclear';
  if (!src.trim()) return null;
  return tree_(lexAt(src, ps, 0, null, ctx.S), { ...ctx, ps, depth: ctx.depth + 1, first: null, leadWords: null });
}

/**
 * @param {unknown} command the command line the tool is about to run
 * @param {{ ps?: boolean, resolveAlias?: (name: string) => string | null, budgetMs?: number }} [opts]
 *   `ps`: PowerShell; `resolveAlias`: the configured git alias of that name, if any; `budgetMs`:
 *   wall-clock budget (1500 ms)
 * @returns {'push' | 'unclear' | null}
 */
export function pushVerdict(command, opts = {}) {
  if (typeof command !== 'string' || !command) return null;
  if (command.length > MAX_LENGTH) return 'unclear';
  const budget = Number.isFinite(opts.budgetMs) && opts.budgetMs >= 0 ? opts.budgetMs : BUDGET_MS;
  const S = { deadline: Date.now() + budget, ticks: 0, memo: new Map(), chains: new WeakMap(), written: new Set() };
  const ps = opts.ps === true;
  try {
    const ctx = {
      ps,
      resolveAlias: typeof opts.resolveAlias === 'function' ? opts.resolveAlias : null,
      depth: 0,
      S,
      configLine: CONFIG_LINE.test(command),
      lineHasGit: /git/i.test(command),
      extLine: /ext::/i.test(command),
      aliases: null,
      fed: false,
      first: null, // DQ-42: the line's first command, when nothing comes before it
      leadWords: null,
      // DQ-37: under coproc a shell's stdin is not known
      inherit: !ps && /\bcoproc\b/.test(command) ? unknownStdin : undefined,
    };
    S.top = command;
    S.notes = new Map();
    const top = lexAt(command, ps, 0, null, S);
    S.top = null;
    ctx.first = top.first;
    let v = null;
    // DQ-39: BASH_CMDS / BASH_ALIASES anywhere outside a comment of the line
    const binds = command.match(BIND_TABLE)?.length ?? 0;
    if (binds) {
      let inComments = 0;
      for (const note of S.notes.values()) inComments += note.match(BIND_TABLE)?.length ?? 0;
      if (binds > inComments) v = 'unclear';
    }
    if (!ps) {
      // DQ-37, DQ-39: text holding a substitution inside square brackets, on any line: bash may
      // evaluate it (`$((x))`, `${x:v}`, `arr[v]=1`, `$[…]`). Read what it would run: a push is a
      // push, anything else unclear. Not the arguments of awk, sed, grep or rg as the command word.
      const subs = subscriptSubs(command, S);
      const own = subs.length ? ownTextSubs(top, S) : null;
      for (const inner of subs) {
        const left = own.get(inner);
        if (left) {
          own.set(inner, left - 1);
          continue;
        }
        v = worse(v, worse('unclear', text(inner, ctx, false)));
        if (v === 'push') return v;
      }
    }
    return worse(v, tree_(top, ctx));
  } catch {
    // Text this reader fails on (substitutions nested thousands deep, a line it cannot read in time) is not known to be safe.
    return 'unclear';
  }
}
// [SCOPE 165 / T022] END
