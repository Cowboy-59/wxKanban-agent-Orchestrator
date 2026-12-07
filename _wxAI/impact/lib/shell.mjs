// What a Bash command would change (SCOPE-137 Amendment A, FR-008a).
//
// The AI-edit hook checks edits made with the edit tools; this lets it check the same change made
// through Bash. It reads a command the way a shell would, well enough to find:
//   - files the command writes or deletes: redirects, tee, sed -i, perl -i, cp/mv destinations,
//     rm, truncate, git checkout/restore, and PowerShell Set-Content / Out-File / Add-Content;
//   - SQL sent through a database client (psql, mysql, sqlite3, sqlcmd, mongosh), inline or by -f.
// It does not run anything. A command it cannot read is treated as writing nothing it can name,
// so the hook stays silent rather than guessing.

// [SCOPE 137 / T018] BEGIN — Read a Bash command: files it writes or deletes, and SQL it runs (FR-008a)
// MODIFIED-BY: [SCOPE 137 / T020] — MSYS drive paths (/e/...) are read as Windows paths
const NOWHERE = /^(\/dev\/null|nul|\$null|&[12]|-)$/i;
const DB_CLIENT = /^(psql|mysql|mariadb|sqlite3|sqlcmd|mongosh|mongo)(\.exe)?$/i;

/**
 * Remove here-document bodies: they are data written somewhere, not commands. The bodies are
 * returned too, with the line that opened each, so a script fed to an interpreter can be read.
 */
function stripHeredocs(command) {
  const lines = command.split(/\r?\n/);
  const out = [];
  const docs = [];
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i]);
    const m = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(lines[i]);
    if (!m) continue;
    const end = m[2];
    const header = lines[i];
    const body = [];
    while (i + 1 < lines.length && lines[i + 1].trim() !== end) body.push(lines[++i]);
    i++; // the delimiter line
    docs.push({ header, body: body.join('\n') });
  }
  return { text: out.join('\n'), docs };
}

// Triage 2026-12-03 #17 (beff59e1): a file rewritten by a Python or Node script run through Bash
// was never judged — the reader knew redirects and sed, not interpreters. It now reads the code an
// interpreter runs (inline -c/-e, a here-document, or a script file the caller lets it read) and,
// when that code writes files, names the path literals it holds. Code that writes but names no
// path is reported as opaque, so the hook can say it did not check, instead of staying silent.
const INTERPRETER = /^(python[0-9.]*|pythonw|py|node|deno|bun|tsx|ts-node|ruby|perl|php)(\.exe)?$/i;
const SHELL_C = /^(bash|sh|zsh|dash|pwsh|powershell)(\.exe)?$/i;
const SCRIPT_FILE = /\.(py|pyw|[cm]?[jt]sx?|rb|pl|php)$/i;
const WRITE_API = [
  /\.write_(text|bytes)\s*\(/,
  /\bopen\s*\([^\n]*?,\s*(?:mode\s*=\s*)?['"][rbt]*[wax+]/,
  /\bopen\s*\(?\s*\w+\s*,\s*['"]\s*[>+]/, // perl open(F, '>x')
  /\bshutil\.(copy\w*|move|rmtree)\s*\(/,
  /\bos\.(remove|unlink|rename|replace|rmdir|removedirs|truncate)\s*\(/,
  /\.(unlink|rename|rmdir|touch)\s*\(/,
  /\b(writeFile|appendFile|copyFile|rename|unlink|rm|rmdir|cp|truncate|outputFile|writeJson|outputJson)(Sync)?\s*\(/,
  /\bcreateWriteStream\s*\(/,
  /\bFile\.(write|open|delete|rename)\b/,
  /\bFileUtils\./,
  /\bfile_put_contents\s*\(/,
  /\bDeno\.(writeTextFile|writeFile|remove|rename)\b/,
  /\bBun\.write\s*\(/,
];

/** A word that reads as a file path: has a separator, or is a name with an extension. */
export function looksLikePath(s) {
  if (typeof s !== 'string' || s.length < 3 || s.length > 260) return false;
  if (/:\/\//.test(s) || !/^[\w.@~:\\/+-]+$/.test(s) || /^\\[a-z]/.test(s)) return false;
  if (/[\\/]/.test(s)) return /[A-Za-z0-9_]{2}/.test(s);
  return /^[\w-][\w.-]*\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(s);
}

/** The path-like string literals in a piece of code. */
function pathLiterals(code) {
  const out = new Set();
  for (const m of code.matchAll(/(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g)) {
    if (m[1] === '`' && m[2].includes('${')) continue;
    const s = m[2].replace(/\\\\/g, '\\');
    if (looksLikePath(s)) out.add(s);
  }
  return [...out];
}

/** Paths a piece of code may write: null when it calls no file-writing API. */
export function scriptWrites(code, args = []) {
  if (!WRITE_API.some((re) => re.test(code))) return null;
  return [...new Set([...pathLiterals(code), ...args.filter((a) => !a.startsWith('-') && looksLikePath(a))])];
}

/** Inline code given to an interpreter (-c, -e, --eval, php -r, deno eval) and the words after it. */
function inlineCode(name, args) {
  const flags = /^py/.test(name) ? ['-c'] : name === 'php' ? ['-r'] : name === 'perl' ? ['-e', '-E'] : ['-e', '--eval', '-p', '--print'];
  for (let i = 0; i < args.length; i++) {
    if (flags.includes(args[i])) return { code: args[i + 1] ?? '', rest: args.slice(i + 2) };
    const eq = /^--(?:eval|print)=([\s\S]*)$/.exec(args[i]);
    if (eq && !/^py/.test(name)) return { code: eq[1], rest: args.slice(i + 1) };
  }
  if (name === 'deno' && args[0] === 'eval') return { code: args[1] ?? '', rest: args.slice(2) };
  return null;
}

/** The script file an interpreter runs, and the words after it. */
function scriptOperand(name, args) {
  if (/^py/.test(name) && args.includes('-m')) return null;
  const i = args.findIndex((a) => !a.startsWith('-') && SCRIPT_FILE.test(a));
  return i < 0 ? null : { script: args[i], rest: args.slice(i + 1) };
}

const STDIN_INTERPRETER = /(?:^|[\s;&|(])(?:[^\s;&|]*[\\/])?(python[0-9.]*|pythonw|py|node|deno|bun|ruby|perl|php)(?:\.exe)?(?:\s+-[\w-]*)*\s*(?:-\s*)?<</i;
const NAMED_DOC = /(?:>\s*|\btee\s+(?:-a\s+)?)(['"]?)([^\s'";&|<>]+\.(?:py|pyw|[cm]?[jt]sx?|rb|pl|php))\1/i;

/**
 * A backslash that escapes the next character, as bash reads it: never inside '...'; inside "..."
 * only before " \ $ `; outside quotes only before a quote, a space or an operator, so an unquoted
 * Windows path (E:\dir\file) keeps its backslashes. Without this an escaped \" ended the quoted
 * string early, and a <> inside quoted SQL read as a file write.
 */
function escapes(quote, next) {
  if (next === undefined || quote === "'") return false;
  if (quote === '"') return '"\\$`'.includes(next);
  return /["'\s<>;&|\\]/.test(next);
}

/** Split into simple commands on ; && || | and newlines, outside quotes. */
function segments(command) {
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === '\\' && escapes(quote, command[i + 1])) {
      cur += ch + command[i + 1];
      i++;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '\n' || ch === ';' || (ch === '|' && command[i + 1] !== '|') || (ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      if ((ch === '&' || ch === '|') && command[i + 1] === ch) i++;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/**
 * Shell words, quotes removed. Good enough for paths and flags; it does not expand anything.
 * The returned array carries `quoted`: the indexes of words that held quotes, which are never
 * redirects (a quoted "> note" is text, not an operator).
 */
function words(segment) {
  const out = [];
  const quoted = new Set();
  let cur = '';
  let quote = null;
  let any = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (ch === '\\' && escapes(quote, segment[i + 1])) {
      cur += segment[i + 1];
      if (!quote) any = true; // an escaped operator is text, never a redirect
      i++;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      any = true;
      continue;
    }
    // A redirect glued to the word before it (x>>b.txt) still starts its own word.
    if (ch === '>' && (cur || any) && !/^([12&]|[12&]?>)$/.test(cur)) {
      if (any) quoted.add(out.length);
      out.push(cur);
      cur = '>';
      any = false;
      continue;
    }
    if (/\s/.test(ch)) {
      if (any) quoted.add(out.length);
      if (cur || any) out.push(cur);
      cur = '';
      any = false;
      continue;
    }
    cur += ch;
  }
  if (any) quoted.add(out.length);
  if (cur || any) out.push(cur);
  out.quoted = quoted;
  return out;
}

const operands = (ws) => ws.filter((w) => !w.startsWith('-'));

/**
 * A path as Git Bash (MSYS) writes it on Windows, /e/AI/file, read as the Windows path E:/AI/file.
 * Without this the hook resolved /e/... onto the current drive, found it outside the project, and
 * let the write through unchecked. Other platforms and other paths come back unchanged.
 */
export function fromMsysPath(p, platform = process.platform) {
  if (platform !== 'win32') return p;
  const m = /^\/([a-zA-Z])(\/.*)?$/.exec(String(p));
  return m ? `${m[1].toUpperCase()}:${m[2] ?? '/'}` : p;
}

/**
 * { writes: [path], deletes: [path], sql: [{ text, file? }], scripted: [path], opaque: [cmd] } for
 * a Bash command. Paths are as written in the command (relative to its directory, or absolute);
 * the caller resolves them. `scripted` are paths named by code an interpreter runs that writes
 * files; `opaque` names interpreters whose code writes files but names no path.
 * `opts.readScript(path)` returns a script file's text, or null to leave it unread.
 */
export function readBashCommand(command, opts = {}, depth = 0) {
  const writes = new Set();
  const deletes = new Set();
  const sql = [];
  const scripted = new Set();
  const opaque = new Set();
  const { text, docs } = stripHeredocs(String(command ?? ''));
  const named = new Map();
  const noteScript = (code, rest, who) => {
    const found = scriptWrites(code, rest);
    if (found === null) return;
    if (found.length) found.forEach((f) => scripted.add(f));
    else opaque.add(who);
  };
  for (const d of docs) {
    const interp = STDIN_INTERPRETER.exec(d.header);
    if (interp) noteScript(d.body, [], interp[1].toLowerCase());
    const file = NAMED_DOC.exec(d.header);
    if (file) named.set(file[2], d.body);
  }
  for (const seg of segments(text)) {
    let ws = words(seg);
    const quoted = ws.quoted;
    // Redirects anywhere in the command: >file, > file, >>file, 1>file, &>file. Not 2> (errors).
    const rest = [];
    for (let i = 0; i < ws.length; i++) {
      const m = quoted.has(i) ? null : /^(?:1|&)?(>>?)(.*)$/.exec(ws[i]);
      if (m && !/^2>/.test(ws[i]) && !/^>&/.test(ws[i])) {
        const target = m[2] || ws[++i];
        if (target && !NOWHERE.test(target)) writes.add(target);
        continue;
      }
      if (/^2>>?/.test(ws[i])) {
        if (ws[i] === '2>' || ws[i] === '2>>') i++;
        continue;
      }
      rest.push(ws[i]);
    }
    ws = rest;
    // Skip leading env assignments and wrappers (sudo, env, time, npx).
    while (ws.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[0]) || ['sudo', 'env', 'time', 'command', 'npx', 'exec'].includes(ws[0]))) ws.shift();
    if (!ws.length) continue;
    const cmd = ws[0].split(/[\\/]/).pop();
    const args = ws.slice(1);
    const ops = operands(args);
    switch (cmd.toLowerCase()) {
      case 'tee':
        ops.forEach((f) => writes.add(f));
        break;
      case 'sed':
      case 'gsed':
        if (args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'))) {
          // The script is the first operand unless given with -e / -f.
          const scripted = args.some((a) => a === '-e' || a === '-f' || a === '--expression' || a === '--file');
          const files = args.filter((a, i) => !a.startsWith('-') && !['-e', '-f', '--expression', '--file'].includes(args[i - 1]));
          (scripted ? files : files.slice(1)).forEach((f) => writes.add(f));
        }
        break;
      case 'perl':
        if (args.some((a) => /^-[a-zA-Z]*i/.test(a))) {
          const files = args.filter((a, i) => !a.startsWith('-') && args[i - 1] !== '-e' && args[i - 1] !== '-E');
          files.forEach((f) => writes.add(f));
        }
        break;
      case 'cp':
      case 'mv':
      case 'install':
        if (ops.length >= 2) writes.add(ops[ops.length - 1]);
        if (cmd === 'mv') ops.slice(0, -1).forEach((f) => deletes.add(f));
        break;
      case 'rm':
      case 'unlink':
      case 'del':
      case 'remove-item':
        ops.forEach((f) => deletes.add(f));
        break;
      case 'truncate':
        args.filter((a, i) => !a.startsWith('-') && !['-s', '--size'].includes(args[i - 1])).forEach((f) => writes.add(f));
        break;
      case 'git':
        if (['checkout', 'restore'].includes(ops[0])) {
          const dash = args.indexOf('--');
          (dash >= 0 ? args.slice(dash + 1) : ops.slice(1).filter((f) => /[./\\]/.test(f))).forEach((f) => writes.add(f));
        }
        break;
      case 'set-content':
      case 'add-content':
      case 'out-file': {
        const named = args.findIndex((a) => /^-(path|filepath|literalpath)$/i.test(a));
        const target = named >= 0 ? args[named + 1] : ops[0];
        if (target) writes.add(target);
        break;
      }
      default:
        break;
    }
    if (DB_CLIENT.test(cmd)) {
      const fIdx = args.findIndex((a) => a === '-f' || a === '--file' || a === '-i' || a === '-input');
      sql.push({ text: seg, ...(fIdx >= 0 && args[fIdx + 1] ? { file: args[fIdx + 1] } : {}) });
    }
    // Triage #17: code an interpreter runs, and commands handed to an inner shell.
    if (INTERPRETER.test(cmd)) {
      const name = cmd.toLowerCase().replace(/\.exe$/, '');
      const inline = inlineCode(name, args);
      if (inline) noteScript(inline.code, inline.rest, name);
      else {
        const s = scriptOperand(name, args);
        const code = s ? named.get(s.script) ?? opts.readScript?.(s.script) ?? null : null;
        if (s && typeof code === 'string') noteScript(code, s.rest, name);
      }
    }
    if (SHELL_C.test(cmd) && depth < 3) {
      const i = args.findIndex((a) => /^-(c|command)$/i.test(a));
      if (i >= 0 && args[i + 1]) {
        const inner = readBashCommand(args[i + 1], opts, depth + 1);
        inner.writes.forEach((f) => writes.add(f));
        inner.deletes.forEach((f) => deletes.add(f));
        sql.push(...inner.sql);
        inner.scripted.forEach((f) => scripted.add(f));
        inner.opaque.forEach((f) => opaque.add(f));
      }
    }
  }
  return { writes: [...writes], deletes: [...deletes], sql, scripted: [...scripted], opaque: [...opaque] };
}
// [SCOPE 137 / T018] END
