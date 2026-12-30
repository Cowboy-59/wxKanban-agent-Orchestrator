// Context Engine: does this Claude Code still have the hook behaviors the engine relies on? (SCOPE-093 FR-026 b)
//
// A real trial of each behavior needs a model call, which no session start can afford. The probe
// instead looks in the Claude Code program that runs this session for the field name each behavior
// goes through. A renamed or removed field is found here; a field that is still there but acts
// differently is found by the regression suite on every kit release (tests/engine-regression/).
// The answer is kept until the program file changes. A program that cannot be found or read in time
// is "unchecked", which is not a failure.

import { closeSync, existsSync, openSync, readFileSync, readlinkSync, readSync, realpathSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { engineHome, writePrivate } from './paths.mjs';

// [SCOPE 093 / T013] BEGIN — each behavior, the field it goes through, and what happens without it
export const BEHAVIORS = {
  replace: { field: 'updatedToolOutput', stopped: 'trimming tool results', fallback: 'results pass whole' },
  refuse: { field: 'permissionDecisionReason', stopped: 'refusing an oversized read', fallback: 'such reads go through' },
  start: { field: 'additionalContext', stopped: 'putting the saved state back at session start', fallback: 'read .claude/resume/engine-state.json by hand' },
  summary: { field: 'newCustomInstructions', stopped: 'adding to the compaction instruction', fallback: 'the standard summary is used' },
};
// Tells Claude Code from any other program (a shell, Node itself).
const CLAUDE_CODE_SIGN = 'PostToolUse';
const BUDGET_MS = 600;
const CHUNK = 8 * 1024 * 1024;
// [SCOPE 093 / T013] END

// [SCOPE 093 / T013] BEGIN — programs that may be the running Claude Code, most certain first
function* candidates(env) {
  if (env.CLAUDE_CODE_EXECPATH) yield env.CLAUDE_CODE_EXECPATH;
  if (process.platform === 'linux') {
    // The hook's parents: a shell, then Claude Code.
    for (let pid = process.ppid, up = 0; pid > 1 && up < 3; up++) {
      try {
        yield readlinkSync(`/proc/${pid}/exe`);
        pid = Number(/^PPid:\s*(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0);
      } catch {
        break;
      }
    }
  }
  const names = process.platform === 'win32' ? ['claude.exe'] : ['claude'];
  for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter)) for (const n of names) if (dir) yield join(dir, n);
}
// [SCOPE 093 / T013] END

// [SCOPE 093 / T013] BEGIN — which words a file holds; null when the time runs out first
export function findWords(file, words, deadline) {
  const missing = new Set(words);
  const overlap = Math.max(...words.map((w) => w.length));
  const buffer = Buffer.alloc(CHUNK);
  const fd = openSync(file, 'r');
  try {
    for (let at = 0; missing.size; ) {
      if (Date.now() > deadline) return null;
      const n = readSync(fd, buffer, 0, CHUNK, at);
      const part = buffer.subarray(0, n);
      for (const w of missing) if (part.includes(w)) missing.delete(w);
      if (n <= overlap) break;
      at += n - overlap;
    }
  } finally {
    closeSync(fd);
  }
  return new Set(words.filter((w) => !missing.has(w)));
}
// [SCOPE 093 / T013] END

// [SCOPE 093 / T013] BEGIN — the probe: { checked, failed: [behavior names] }
export function probe({ env = process.env, budgetMs = BUDGET_MS } = {}) {
  const deadline = Date.now() + budgetMs;
  const fields = Object.values(BEHAVIORS).map((b) => b.field);
  const cacheFile = join(engineHome(env), 'probe.json');
  let cache = {};
  try {
    cache = JSON.parse(readFileSync(cacheFile, 'utf8')) ?? {};
  } catch {
    /* first run */
  }
  const tried = new Set();
  for (const candidate of candidates(env)) {
    try {
      if (!existsSync(candidate)) continue;
      const file = realpathSync(candidate);
      const stat = statSync(file);
      if (tried.has(file) || !stat.isFile()) continue;
      tried.add(file);
      const key = [file, stat.size, stat.mtimeMs, ...fields].join('|');
      if (cache.key === key) return { checked: true, failed: cache.failed };
      const found = findWords(file, [CLAUDE_CODE_SIGN, ...fields], deadline);
      if (!found) break;
      if (!found.has(CLAUDE_CODE_SIGN)) continue;
      const failed = Object.keys(BEHAVIORS).filter((name) => !found.has(BEHAVIORS[name].field));
      try {
        writePrivate(cacheFile, `${JSON.stringify({ key, failed })}\n`, env);
      } catch {
        /* checked again next time */
      }
      return { checked: true, failed };
    } catch {
      /* not readable: try the next one */
    }
  }
  return { checked: false, failed: [] };
}
// [SCOPE 093 / T013] END

// [SCOPE 093 / T013] BEGIN — one plain line: what stopped, and what happens instead
// MODIFIED-BY [SCOPE 093 / T023] — the caller names the fallback in use for the trim, when there is one
export function probeNotice(failed, { replace = null } = {}) {
  const instead = (n) => (n === 'replace' && replace) || BEHAVIORS[n].fallback;
  return `Context engine: this Claude Code version no longer supports ${failed.map((n) => `${BEHAVIORS[n].stopped} (${instead(n)})`).join('; ')}. The session continues.`;
}
// [SCOPE 093 / T013] END
