// Context Engine: the brief a helper starts from, and its bounded report (SCOPE-093 FR-021).
//
// A brief is built from what the caller passes in, with no model call. It is a starting point, not a
// fence: the helper may fetch more and says what. It never carries content of a saved original or of
// the state file. A `search` helper is the lean agent (search tools only, no project guide, easy
// tier); a `code` helper is the general agent, which keeps the always-on guide.
//
// The full detail of every report is a file in the repo's engine folder, made together with the brief.

import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { approvedMap, areasFor } from './area-map.mjs';
import { cliCommand, repoDir, stateFile, writePrivate } from './paths.mjs';
import { secretIn } from './secrets.mjs';
import { isDamagedState, readState } from './state.mjs';

// [SCOPE 093 / T017] BEGIN — helper kinds and limits
export const MAX_REPORT = 2_000;
export const HELPERS = {
  search: { agent: 'lean-finder', tier: 'easy' },
  code: { agent: 'general-purpose', tier: 'heavy' },
};
const TIER_NAMES = ['easy', 'moderate', 'heavy'];
const MAX_TASK = 2_000;
const MAX_NOTE = 300;
const MAX_NOTES = 20;
// Shorter shared text is a name or an id, not content.
const MIN_COPIED = 20;
const MIN_COPIED_LINE = 40;
const REPORT_DAYS = 30;
const BEYOND = /^Fetched beyond the brief:.*$/m;
// [SCOPE 093 / T017] END

// [SCOPE 093 / T017] BEGIN — where helper reports are kept
export function reportsDir(root, env = process.env) {
  return join(repoDir(root, env), 'reports');
}

function removeOldReports(root, env) {
  const dir = reportsDir(root, env);
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    if (Date.now() - statSync(file).mtimeMs > REPORT_DAYS * 86_400_000) rmSync(file, { force: true });
  }
}
// [SCOPE 093 / T017] END

// [SCOPE 093 / T017] BEGIN — is a path the same as a folder or file, or inside it? Links are followed
const real = (path) => (existsSync(path) ? realpathSync(path) : resolve(path));

function isInside(path, dir) {
  const rel = relative(real(dir), real(path));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
// [SCOPE 093 / T017] END

// [SCOPE 093 / T017] BEGIN — does a text repeat an entry of the state file, or a line of a saved original?
const flat = (text) => text.replace(/\s+/g, ' ').trim().toLowerCase();

// MODIFIED-BY [SCOPE 093 / T040] — a line that is only the path of a file in the repo is a name, not content, on either side
function isRepoPath(line, root) {
  const path = line.trim().replace(/^[-*] +/, '').replace(/^(["'`])(.*)\1$/, '$2').replace(/:\d+(-\d+)?$/, '');
  const file = resolve(root, path);
  return path !== '' && existsSync(file) && isInside(file, root);
}

function copiedFrom(texts, root, env) {
  const state = readState(root, env);
  // Areas and file names are what a brief is made of; the rest are the session's own facts.
  const facts = [state.nextStep, ...state.done, ...state.decisions, ...state.failed].filter(Boolean).map(flat).filter((f) => f.length >= MIN_COPIED);
  const given = texts.map(flat);
  if (given.some((t) => facts.some((f) => t.includes(f)))) return 'the state file';
  const lines = new Set(texts.flatMap((t) => t.split('\n')).filter((l) => !isRepoPath(l, root)).map(flat).filter((l) => l.length >= MIN_COPIED_LINE));
  const sessions = join(repoDir(root, env), 'sessions');
  if (!existsSync(sessions)) return null;
  for (const entry of readdirSync(sessions, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const saved = readFileSync(join(entry.parentPath, entry.name), 'utf8');
    const whole = flat(saved);
    if ([...lines].some((l) => whole.includes(l))) return 'a saved original';
    const isCopied = (raw) => {
      const l = flat(raw);
      return l.length >= MIN_COPIED_LINE && given.some((t) => t.includes(l)) && !isRepoPath(raw, root);
    };
    if (saved.split('\n').some(isCopied)) return 'a saved original';
  }
  return null;
}
// [SCOPE 093 / T017] END

// [SCOPE 093 / T017] BEGIN — checks on what goes into a brief; a message never repeats the text
function checkText(name, text, max, { lines = false } = {}) {
  if (typeof text !== 'string' || !text.trim()) throw new Error(`brief: ${name} is empty`);
  if (text.length > max) throw new Error(`brief: ${name} is longer than ${max} characters; give a path instead`);
  if (!lines && /[\r\n\u2028\u2029]/.test(text)) throw new Error(`brief: ${name} is more than one line`);
  const secret = secretIn(text);
  if (secret) throw new Error(`brief: ${name} looks like a secret or personal data (${secret})`);
}

// MODIFIED-BY [SCOPE 093 / T040] — a damaged state file that was set aside is refused too
function checkPath(name, path, root, env, allowed) {
  checkText(name, path, MAX_NOTE);
  const file = resolve(root, path.replace(/:\d+(-\d+)?$/, ''));
  if (isInside(file, stateFile(root, env)) || isDamagedState(real(file), root, env) || isInside(file, join(repoDir(root, env), 'sessions'))) throw new Error(`brief: ${name} is the state file or a saved original; a helper never gets those`);
  if (!isInside(file, allowed)) throw new Error(`brief: ${name} is outside ${allowed}`);
  if (!existsSync(file)) throw new Error(`brief: ${name} does not exist`);
}
// [SCOPE 093 / T017] END

// [SCOPE 093 / T017] BEGIN — the model for a tier, from the Tier Table; without the kit only the agent file's own model counts
async function modelFor(tier, root) {
  const table = new URL('../routing/tiers.mjs', import.meta.url);
  if (!existsSync(table)) return null;
  const { resolveTier } = await import(table.href);
  return resolveTier({ difficulty: tier, root, log: false }).model;
}
// [SCOPE 093 / T017] END

// [SCOPE 093 / T027] BEGIN — the areas of the approved map a helper starts in, by its start paths and its scope
async function mappedAreas(root, from, scope) {
  const map = await approvedMap(root);
  if (!map) return [];
  return areasFor(map, { scope, paths: from.map((p) => relative(root, resolve(root, p.replace(/:\d+(-\d+)?$/, '')))) });
}
// [SCOPE 093 / T027] END

// [SCOPE 093 / T017] BEGIN — build one brief: { agent, tier, model, prompt, report }; the report file exists from here on
// MODIFIED-BY [SCOPE 093 / T027] — the brief names the areas its start paths and its scope are in
// MODIFIED-BY [SCOPE 093 / T033] — names the report command as it is called in this repo
export async function buildBrief(root, { kind, task, areas = [], from = [], scope = null, digest = null, known = [], ruledOut = [], tier = null }, env = process.env) {
  if (!Object.hasOwn(HELPERS, kind ?? '')) throw new Error(`brief: the kind is ${Object.keys(HELPERS).join(' or ')}`);
  if (tier && !TIER_NAMES.includes(tier)) throw new Error(`brief: the tier is ${TIER_NAMES.join(', ')}`);
  if (tier && kind === 'search' && tier !== 'easy') throw new Error('brief: a search helper runs on the easy tier');
  checkText('the task', task, MAX_TASK, { lines: true });
  for (const [name, list] of Object.entries({ area: areas, known, 'ruled out': ruledOut })) {
    if (list.length > MAX_NOTES) throw new Error(`brief: more than ${MAX_NOTES} entries in "${name}"`);
    for (const text of list) checkText(`an entry in "${name}"`, text, MAX_NOTE);
  }
  for (const path of from) checkPath('a start path', path, root, env, root);
  if (digest) checkPath('the digest path', digest, root, env, join(repoDir(root, env), 'digests'));
  const source = copiedFrom([task, ...known, ...ruledOut], root, env);
  if (source) throw new Error(`brief: it repeats content of ${source}; say it in your own words or name a tracked file`);

  removeOldReports(root, env);
  const report = join(reportsDir(root, env), `${new Date().toISOString().slice(0, 10)}-${randomBytes(4).toString('hex')}.md`);
  const list = (label, items) => (items.length ? [`${label}:`, ...items.map((i) => `- ${i}`)] : [`${label}: none given`]);
  const mapped = await mappedAreas(root, from, scope);
  const prompt = [
    `Task: ${task.trim()}`,
    `Area: ${[...new Set([...areas, ...mapped])].join(', ') || 'not named'}${mapped.length ? ' (the digest and rules of a mapped area are added when you first touch a file in it)' : ''}`,
    ...list('Start from', from),
    `Scope digest: ${digest ? `${digest} (read it in place of the spec, plan and data model)` : 'none'}`,
    ...list('Known', known),
    ...list('Ruled out', ruledOut),
    '',
    'This brief is a starting point, not a fence: read more when the task needs it, and say so in the report.',
    '',
    `Report, ${MAX_REPORT} characters at most:`,
    '1. The answer, each fact with file:line. No file dumps.',
    '2. One line "Fetched beyond the brief: <paths, or none>".',
    `3. One line "Full detail: ${report}".`,
    kind === 'search' ? 'You cannot write that file: the caller saves your report there.' : `Save the full detail first: ${cliCommand(root)} report "${report}" with the full text on standard input. It prints the report to give back.`,
  ].join('\n');
  writePrivate(report, `# Helper report\n\nNot filled in yet. The brief was:\n\n${prompt}\n`, env);
  const used = tier ?? HELPERS[kind].tier;
  return { agent: HELPERS[kind].agent, tier: used, model: await modelFor(used, root), prompt, report };
}
// [SCOPE 093 / T017] END

// [SCOPE 093 / T017] BEGIN — what is wrong with a report; an empty list when it is good
export function reportFaults(text) {
  const faults = [];
  if (text.length > MAX_REPORT) faults.push(`it is longer than ${MAX_REPORT} characters`);
  if (!BEYOND.test(text)) faults.push('it has no line "Fetched beyond the brief: ..."');
  const path = /^Full detail: (.+)$/m.exec(text)?.[1].trim();
  if (!path) faults.push('it has no line "Full detail: <path>"');
  else if (!existsSync(path)) faults.push('its full-detail file does not exist');
  return faults;
}
// [SCOPE 093 / T017] END

// [SCOPE 093 / T017] BEGIN — save the full text and give back the bounded report
export function saveReport(root, file, text, env = process.env) {
  if (!isInside(file, reportsDir(root, env)) || !existsSync(file)) throw new Error('report: the path is not a report file made with a brief');
  const beyond = BEYOND.exec(text)?.[0];
  if (!beyond) throw new Error('report: add one line "Fetched beyond the brief: <paths, or none>"');
  writePrivate(file, text.endsWith('\n') ? text : `${text}\n`, env);
  const tail = `Full detail: ${file}`;
  const body = text.replace(/^Full detail:.*$/gm, '').trim();
  if (body.length + tail.length + 1 <= MAX_REPORT) return `${body}\n${tail}`;
  const end = `[cut; the rest is in the file]\n${beyond.length > 500 ? `${beyond.slice(0, 480)} ... (rest in the file)` : beyond}\n${tail}`;
  return `${body.replace(BEYOND, '').trim().slice(0, MAX_REPORT - end.length - 1)}\n${end}`;
}
// [SCOPE 093 / T017] END
