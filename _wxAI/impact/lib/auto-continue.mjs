// The Change Impact hook's narrow auto-continue (SPEC-164 FR-006).
//
// Two cases, and only these two, go on with a gate-log entry and no question:
//   test-text-only      an edit inside a test file that changes only string text and comments: the
//                       code with every string and comment blanked is the same before and after.
//                       It skips only the Impact Boundary question; possible data loss still stops.
//   same-spec-rollback  a rollback .sql file under specs/NNN-name/ whose only possible data loss is
//                       DROP TABLE of tables that a non-rollback .sql in the same spec folder creates.
//                       A table from another spec, or any other data-loss kind, still stops.
//
// Gated by preferences.mode in decisions/settings.yaml (the Ask Gate settings, SPEC-164 FR-007):
//   off (default)  nothing changes, nothing is logged
//   observe        the hook decides exactly as before; the case is logged as would-continue
//   enforce        the case continues, logged as hook-continue
// Anything that cannot be read or proven is not a case: the normal decision stands (fail closed).

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

// [SCOPE 164 / T009] BEGIN — Change Impact narrow auto-continue: test-text-only and same-spec rollback (FR-006)
// [SCOPE 164 / T009] MODIFIED-BY — review fix: a multi-table DROP list counts every table; a non-table drop stops
const TEST_PATH_RE = /(?:^|\/)(?:tests?|__tests__|e2e|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const CODE_EXT_RE = /\.[cm]?[jt]sx?$/i;

/** A test file: under a tests/ (or __tests__, e2e) folder, or named *.test.* / *.spec.*. */
export function isTestFile(file) {
  const f = String(file ?? '').replace(/\\/g, '/');
  return CODE_EXT_RE.test(f) && TEST_PATH_RE.test(f);
}

/**
 * The code with every string literal emptied and every comment removed. A template literal with a
 * ${...} part is kept whole: it holds code, so a change in it is a code change.
 */
export function codeSkeleton(src) {
  const s = String(src ?? '');
  let out = '';
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    const n = s[i + 1];
    if (c === '/' && n === '/') {
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && n === '*') {
      const end = s.indexOf('*/', i + 2);
      i = end < 0 ? s.length : end + 2;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      let code = false;
      while (j < s.length && s[j] !== c) {
        if (s[j] === '\\') j++;
        else if (c === '`' && s[j] === '$' && s[j + 1] === '{') code = true;
        else if (c !== '`' && s[j] === '\n') break;
        j++;
      }
      out += code ? s.slice(i, j + 1) : `${c}${c}`;
      i = j + 1;
      continue;
    }
    if (!/\s/.test(c)) out += c;
    i++;
  }
  return out;
}

/** True for an edit in a test file whose code is unchanged once strings and comments are blanked. */
export function isTestTextOnlyEdit({ file, oldSrc, newSrc }) {
  if (!isTestFile(file) || typeof oldSrc !== 'string' || !oldSrc || typeof newSrc !== 'string') return false;
  if (oldSrc === newSrc) return false;
  return codeSkeleton(oldSrc) === codeSkeleton(newSrc);
}

const SPEC_DIR_RE = /^(specs\/\d{3,}-[^/]+)\//i;
const bareTable = (t) => String(t ?? '').replace(/["`[\]]/g, '').split('.').pop().toLowerCase();

function sqlFilesUnder(dir, depth = 0) {
  if (depth > 4 || !existsSync(dir)) return [];
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...sqlFilesUnder(p, depth + 1));
    else if (/\.sql$/i.test(e.name) && !/rollback/i.test(e.name)) out.push(p);
  }
  return out;
}

/** Tables created by the non-rollback .sql files of one spec folder (lowercase, bare names). */
export function tablesCreatedInSpec(root, specDir) {
  const made = new Set();
  for (const f of sqlFilesUnder(join(root, specDir))) {
    let text = '';
    try {
      text = readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    const re = /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?([\w.]+)["`\]]?/gi;
    let m;
    while ((m = re.exec(text)) !== null) made.add(bareTable(m[1]));
  }
  return made;
}

const TABLE_NAME_RE = /^(?:["`[]?\w+["`\]]?\.)*["`[]?\w+["`\]]?$/;

/**
 * Every table named by every DROP statement in the SQL text, lowercase and bare. A multi-table drop
 * ("a, b, c") names each table. Null when the text drops anything that is not a table (a column, a
 * schema, a constraint ...) or a name cannot be read: the caller then stops (fail closed).
 */
export function droppedTablesIn(src) {
  const text = String(src ?? '').replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
  const tables = [];
  const re = /\bDROP\s+(\w+)/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[1].toLowerCase() !== 'table') return null;
    const stmt = text.slice(re.lastIndex).split(';')[0]
      .replace(/^\s*IF\s+EXISTS\b/i, '')
      .replace(/\b(?:CASCADE|RESTRICT)\s*$/i, '');
    for (const part of stmt.split(',')) {
      const name = part.trim();
      if (!TABLE_NAME_RE.test(name)) return null;
      tables.push(bareTable(name));
    }
  }
  return tables;
}

/**
 * The rollback case: { specDir, tables } when the file is a rollback .sql under specs/NNN-name/ and
 * every data-loss finding is a DROP TABLE of a table that spec creates; otherwise null. With the new
 * file text (src), every table of every DROP list in it must also be created by that spec.
 */
export function sameSpecRollback({ root, file, dataLoss, src }) {
  const f = String(file ?? '').replace(/\\/g, '/');
  const m = SPEC_DIR_RE.exec(f);
  if (!m || !/\.sql$/i.test(f) || !/rollback/i.test(basename(f))) return null;
  const list = Array.isArray(dataLoss) ? dataLoss : [];
  if (!list.length || list.some((d) => d?.kind !== 'drop-table' || !d.table)) return null;
  const parsed = typeof src === 'string' ? droppedTablesIn(src) : [];
  if (parsed === null) return null;
  const made = tablesCreatedInSpec(root, m[1]);
  const tables = [...new Set([...list.map((d) => bareTable(d.table)), ...parsed])];
  return tables.every((t) => made.has(t)) ? { specDir: m[1], tables } : null;
}

/** The preferences tier mode for this repo: off | observe | enforce. Unreadable means off. */
export async function preferencesModeFor(root) {
  try {
    const file = join(HERE, '..', '..', 'askgate', 'settings.mjs');
    if (!existsSync(file)) return 'off';
    const { readSettings } = await import(pathToFileURL(file).href);
    const mode = readSettings(root)?.preferences?.mode;
    return mode === 'observe' || mode === 'enforce' ? mode : 'off';
  } catch {
    return 'off';
  }
}

async function defaultLog(root, event) {
  try {
    const file = join(HERE, '..', '..', 'askgate', 'log.mjs');
    if (!existsSync(file)) return false;
    const { logOutcome } = await import(pathToFileURL(file).href);
    return logOutcome(root, event);
  } catch {
    return false;
  }
}

/**
 * Decide the auto-continue for one proposed edit.
 *   stage 'data-loss': only the same-spec rollback case applies.
 *   stage 'boundary':  only the test-text-only case applies.
 * Returns { continue: true, case, text } in enforce mode for a case (logged as hook-continue),
 * or null (the hook decides as before; observe mode logs the would-continue).
 */
export async function autoContinue({ root, stage, file, oldSrc, newSrc, dataLoss, session = null }, deps = {}) {
  let found = null;
  let detail = {};
  if (stage === 'data-loss') {
    const r = sameSpecRollback({ root, file, dataLoss, src: newSrc });
    if (r) {
      found = 'same-spec-rollback';
      detail = { tables: r.tables, spec: r.specDir.replace(/^specs\//i, '') };
    }
  } else if (stage === 'boundary' && isTestTextOnlyEdit({ file, oldSrc, newSrc })) {
    found = 'test-text-only';
  }
  if (!found) return null;
  const mode = deps.mode ?? (await preferencesModeFor(root));
  if (mode === 'off') return null;
  const log = deps.log ?? defaultLog;
  const event = {
    time: new Date().toISOString(), session, intercept: 'impact-hook', question: `Change Impact ${stage} stop on ${file}`,
    outcome: mode === 'enforce' ? 'hook-continue' : 'observed', class: null, ledgerId: null, score: null,
    wouldHaveAnswered: false, mode, kind: found, prefId: null, file, ...detail,
    ...(mode === 'observe' ? { wouldContinue: true } : {}),
  };
  await log(root, event);
  if (mode !== 'enforce') return null;
  const why = found === 'test-text-only'
    ? 'only string text and comments changed in a test file'
    : `a rollback for table${detail.tables.length === 1 ? '' : 's'} ${detail.tables.join(', ')} created in the same spec (${detail.spec})`;
  return { continue: true, case: found, text: `Change Impact: auto-continued (${found}): ${why}. Logged as hook-continue in decisions/gate-log.jsonl (SPEC-164 FR-006); no question needed.` };
}
// [SCOPE 164 / T009] END
