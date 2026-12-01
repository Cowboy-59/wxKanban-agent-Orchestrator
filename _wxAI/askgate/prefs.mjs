// Decision preferences (SPEC-164): an owner-approved preferences tier for the Ask Gate.
//
//   ~/.wxai/preferences.yaml   the owner's rules, one entry per rule (FR-001):
//       - id: P-0001
//         kind: go-with-recommendation     # a question-kind slug from KIND_RULES (FR-003)
//         pattern: "recommend"             # comma-separated keywords; every one must appear
//         answer: "as recommended"
//         confidence: high                 # high | medium | low (informational)
//         neverAuto: false                 # true: this rule never answers (FR-002)
//         source: "answer history: 3 identical answers"
//         count: 3
//         approvedBy: "owner"
//         date: 2026-11-30
//         revoked: false
//   ~/.wxai/pref-answers.jsonl the owner's answer history, one JSON line per event (FR-004).
//
// Tier order in the gate: repo ledger, then preferences, then the global tier / assumption.
// A classifier blocker, a hard-stop kind (data loss, destructive DDL, push or deploy, secrets) and
// a never-auto rule always win over a preference (FR-002). Matching is deterministic: a kind slug
// plus keywords, no embeddings; anything uncertain goes to the owner (FR-003).
//
// Only the owner path writes the preferences file: this script's add / revoke / promote commands,
// with --approved-by naming a person. An agent approver (kain) and a worker process
// (WXAI_WORKER=1) are refused, and hook-ledger-guard.mjs denies direct agent edits (SOC2 CC5.2).
// The file lives in the owner's home and applies to every project, so it may hold no project
// names, paths, emails or SCOPE-/SPEC- numbers (checked on every write).

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { AGENT_APPROVERS, parseLedgerText } from './ledger.mjs';
import { findProjectDetail } from './global.mjs';
import { logOutcome } from './log.mjs';
import { readSettings } from './settings.mjs';

// [SCOPE 164 / T001] BEGIN — Preferences store: paths, read, validate, owner-only write (FR-001)
export const PREF_FIELDS = Object.freeze(['id', 'kind', 'pattern', 'answer', 'confidence', 'neverAuto', 'source', 'count', 'approvedBy', 'date', 'revoked', 'revokedAt', 'revokedBy']);
export const CONFIDENCE = Object.freeze(['high', 'medium', 'low']);
const PREF_ID_RE = /^P-\d{4,}$/;
const KIND_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HEADER = '# Owner decision preferences. Written only by the prefs.mjs owner path (add, promote, revoke). Agents never edit this file.\n';

export function prefsHome(opts = {}) {
  return resolve(opts.home ?? process.env.WXAI_PREFS_HOME ?? homedir());
}

export function preferencesPath(opts = {}) {
  return join(prefsHome(opts), '.wxai', 'preferences.yaml');
}

export function answersPath(opts = {}) {
  return join(prefsHome(opts), '.wxai', 'pref-answers.jsonl');
}

const bool = (v) => v === true || v === 'true';

/** Parse preferences text into typed entries. Throws on anything outside the restricted format. */
export function parsePreferencesText(text) {
  return parseLedgerText(text).map((raw) => {
    const e = { ...raw };
    e.neverAuto = bool(raw.neverAuto);
    e.revoked = bool(raw.revoked);
    e.count = raw.count === null || raw.count === undefined || raw.count === '' ? 0 : Number(raw.count);
    return e;
  });
}

/**
 * The owner's rules. A missing file is no rules. An unreadable or malformed file answers nothing
 * (fail closed) and says why in `error`.
 */
export function readPreferences(opts = {}) {
  const file = preferencesPath(opts);
  if (!existsSync(file)) return { file, entries: [], error: null };
  try {
    return { file, entries: parsePreferencesText(readFileSync(file, 'utf8')), error: null };
  } catch (e) {
    return { file, entries: [], error: e instanceof Error ? e.message : String(e) };
  }
}

/** Problems with one rule, as strings. [] means well formed. */
export function validatePreference(e) {
  const errs = [];
  if (!e || typeof e !== 'object') return ['not an object'];
  for (const k of Object.keys(e)) if (!PREF_FIELDS.includes(k)) errs.push(`unknown field "${k}"`);
  if (typeof e.id !== 'string' || !PREF_ID_RE.test(e.id)) errs.push(`id must look like P-0001 (got ${JSON.stringify(e.id)})`);
  if (typeof e.kind !== 'string' || !KIND_RE.test(e.kind)) errs.push(`kind must be a lowercase slug (got ${JSON.stringify(e.kind)})`);
  else if (HARD_STOP_KINDS.includes(e.kind)) errs.push(`kind ${e.kind} is a hard stop: no preference may answer it`);
  if (!patternKeywords(e.pattern).length) errs.push('pattern must hold at least one keyword');
  if (typeof e.answer !== 'string' || !e.answer.trim()) errs.push('answer is required');
  if (!CONFIDENCE.includes(e.confidence)) errs.push(`confidence must be one of ${CONFIDENCE.join(', ')}`);
  if (typeof e.neverAuto !== 'boolean') errs.push('neverAuto must be true or false');
  if (typeof e.source !== 'string' || !e.source.trim()) errs.push('source is required');
  if (!Number.isInteger(e.count) || e.count < 0) errs.push('count must be a whole number');
  if (typeof e.approvedBy !== 'string' || !e.approvedBy.trim()) errs.push('approvedBy is required');
  else if (AGENT_APPROVERS.includes(e.approvedBy.trim().toLowerCase())) errs.push(`approvedBy cannot be ${e.approvedBy}: an agent never writes a preference`);
  if (typeof e.date !== 'string' || !DATE_RE.test(e.date)) errs.push('date must be YYYY-MM-DD');
  if (typeof e.revoked !== 'boolean') errs.push('revoked must be true or false');
  for (const k of ['kind', 'pattern', 'answer', 'source']) {
    const hits = typeof e[k] === 'string' ? findProjectDetail(e[k]) : [];
    if (hits.length) errs.push(`${k} names project detail (${hits.map((h) => `${h.kind}: ${h.match}`).join(', ')}); preferences apply to every project`);
  }
  return errs;
}

const q = (s) => JSON.stringify(String(s ?? ''));

export function serializePreference(e) {
  const lines = [
    `- id: ${e.id}`,
    `  kind: ${e.kind}`,
    `  pattern: ${q(e.pattern)}`,
    `  answer: ${q(e.answer)}`,
    `  confidence: ${e.confidence}`,
    `  neverAuto: ${e.neverAuto ? 'true' : 'false'}`,
    `  source: ${q(e.source)}`,
    `  count: ${e.count}`,
    `  approvedBy: ${q(e.approvedBy)}`,
    `  date: ${e.date}`,
    `  revoked: ${e.revoked ? 'true' : 'false'}`,
  ];
  if (e.revokedAt) lines.push(`  revokedAt: ${q(e.revokedAt)}`);
  if (e.revokedBy) lines.push(`  revokedBy: ${q(e.revokedBy)}`);
  return `${lines.join('\n')}\n`;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withLock(file, fn) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + 3000;
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx'));
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 10000) unlinkSync(lock);
      } catch {
        // released meanwhile
      }
      if (Date.now() > deadline) throw new Error('the preferences file is locked by another writer; try again');
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    try {
      unlinkSync(lock);
    } catch {
      // already gone
    }
  }
}

function writeAll(file, entries) {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, HEADER + entries.map(serializePreference).join(''), 'utf8');
  renameSync(tmp, file);
}

/** The owner-path guard shared by every write: a person, never an agent or a worker. */
export function ownerRefusal(approvedBy, env = process.env) {
  if (env.WXAI_WORKER === '1') return 'refused: workers may not write preferences (owner path only)';
  if (typeof approvedBy !== 'string' || !approvedBy.trim()) return 'refused: --approved-by must name the owner';
  if (AGENT_APPROVERS.includes(approvedBy.trim().toLowerCase())) return `refused: ${approvedBy} is an agent; only an owner answer writes a preference`;
  return null;
}

function nextPrefId(entries) {
  let max = 0;
  for (const e of entries) {
    const m = /^P-(\d+)$/.exec(e?.id ?? '');
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `P-${String(max + 1).padStart(4, '0')}`;
}

/**
 * Add one rule on the owner's approval. Returns the rule as written; throws and writes nothing
 * when refused (agent, worker, invalid field, project detail, a live rule for the same kind+pattern).
 */
export function addPreference(rule, approvedBy, opts = {}) {
  const refusal = ownerRefusal(approvedBy, opts.env ?? process.env);
  if (refusal) throw new Error(refusal);
  for (const k of Object.keys(rule ?? {})) if (!PREF_FIELDS.includes(k)) throw new Error(`refused: unknown field "${k}"`);
  const file = preferencesPath(opts);
  mkdirSync(dirname(file), { recursive: true });
  return withLock(file, () => {
    const { entries, error } = readPreferences(opts);
    if (error) throw new Error(`refused: the preferences file does not parse (${error})`);
    const built = {
      id: nextPrefId(entries),
      kind: rule?.kind,
      pattern: String(rule?.pattern ?? ''),
      answer: rule?.answer,
      confidence: rule?.confidence ?? 'high',
      neverAuto: bool(rule?.neverAuto),
      source: rule?.source,
      count: rule?.count === undefined ? 0 : Number(rule.count),
      approvedBy: approvedBy.trim(),
      date: rule?.date ?? new Date().toISOString().slice(0, 10),
      revoked: false,
    };
    const errs = validatePreference(built);
    if (errs.length) throw new Error(`refused: ${errs.join('; ')}`);
    const key = patternKeywords(built.pattern).join(',');
    const same = entries.find((e) => !e.revoked && e.kind === built.kind && patternKeywords(e.pattern).join(',') === key);
    if (same) throw new Error(`refused: ${same.id} already covers kind ${built.kind} with the same pattern`);
    writeAll(file, [...entries, built]);
    return built;
  });
}
// [SCOPE 164 / T001] END

// [SCOPE 164 / T003] BEGIN — Deterministic question kind + keyword matcher (FR-003)
const w = (s) => new RegExp(`\\b(?:${s})\\b`, 'i');

/** Kinds no preference may ever answer (FR-002). Checked before any other kind. */
export const HARD_STOP_KINDS = Object.freeze(['secrets', 'data-loss', 'destructive-ddl', 'push-deploy']);

/**
 * Question kinds, first match wins. Hard stops come first so a question that mentions one of them
 * is that kind, whatever else it says. `keyword` is the default pattern when a kind is promoted.
 */
export const KIND_RULES = Object.freeze([
  { kind: 'secrets', keyword: 'secret', re: w('passwords?|passphrases?|secrets?|credentials?|api[ -]?keys?|access[ -]?keys?|private[ -]?keys?|tokens?|env vars?|environment variables?') },
  { kind: 'secrets', keyword: '.env', re: /(^|[\s"'`(])\.env\b/i },
  { kind: 'data-loss', keyword: 'delete', re: w('drop(?:s|ped|ping)? (?:the |a |this |that )?(?:\\w+ )?(?:tables?|schemas?|databases?)|truncat\\w*|delet\\w*|purg\\w*|wip(?:e|es|ed|ing)|destroy\\w*|eras\\w*|overwrit\\w*|data loss|lose (?:the )?data|mass[ -](?:delete|update)|rm -rf|reset --hard') },
  { kind: 'destructive-ddl', keyword: 'drop column', re: w('drop(?:s|ped|ping)? (?:the |a )?(?:\\w+ )?(?:columns?|constraints?|index(?:es)?)|alter (?:table|column)|column type|rename (?:the )?(?:table|column)|ddl') },
  { kind: 'push-deploy', keyword: 'push', re: w('push\\w*|force[ -]push|deploy\\w*|publish\\w*|releas\\w* (?:it|this|to)|go live|ship (?:it|this|to)|production|prod|merge (?:it |this )?(?:in)?to main') },
  { kind: 'approve-undo-only-rollback', keyword: 'rollback', re: w('rollback|roll back|undo[ -]only|undo (?:file|script|sql)') },
  { kind: 'test-text-only-edit', keyword: 'test', re: w('tests? (?:files?|text|assertions?|names?|titles?|descriptions?|fixtures?|expectations?)') },
  { kind: 'commit-local', keyword: 'commit', re: w('commit\\w*') },
  { kind: 'go-with-recommendation', keyword: 'recommend', re: w('recommend\\w*') },
  { kind: 'retry-step', keyword: 'retry', re: w('retry\\w*|re-?run\\w*|try again') },
  { kind: 'file-location', keyword: 'where', re: w('where (?:should|do|does|will) (?:i|we|it|this) (?:go|put|place|store|save|live)|which (?:folder|directory)') },
  { kind: 'naming', keyword: 'name', re: w('nam(?:e|es|ed|ing)|wording|label|title') },
  { kind: 'proceed-next-step', keyword: 'proceed', re: w('proceed|continue|go ahead|carry on|move on|next (?:task|step|wave|unit|phase)') },
]);

const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

/** The pattern's keywords: comma-separated, lowercased, empty ones dropped. */
export function patternKeywords(pattern) {
  return String(pattern ?? '').split(',').map(norm).filter(Boolean);
}

/** The question's kind slug, or null when no kind rule matches (then nothing can answer it). */
export function kindOf(question) {
  const text = typeof question === 'string' ? question : '';
  if (!text.trim()) return null;
  for (const r of KIND_RULES) if (r.re.test(text)) return r.kind;
  return null;
}

const hasKeyword = (text, k) => {
  const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9])${esc}`, 'i').test(text);
};

/**
 * Match a question against the owner's rules. Deterministic: same question, same rules, same answer.
 *   { kind, match: rule | null, nearMiss: [ids], ambiguous: [ids], hardStop, neverAuto: id | null }
 * A rule matches when its kind equals the question's kind and every keyword appears. Revoked rules
 * are ignored. Two matching rules with different answers are ambiguous: no match (FR-003).
 */
export function matchPreference(question, entries) {
  const text = norm(question);
  const kind = kindOf(text);
  const out = { kind, match: null, nearMiss: [], ambiguous: [], hardStop: false, neverAuto: null };
  if (!kind) return out;
  if (HARD_STOP_KINDS.includes(kind)) {
    out.hardStop = true;
    return out;
  }
  const live = (Array.isArray(entries) ? entries : []).filter((e) => e && !e.revoked && e.kind === kind);
  const hits = [];
  for (const e of live) {
    const keys = patternKeywords(e.pattern);
    if (keys.length && keys.every((k) => hasKeyword(text, k))) hits.push(e);
    else out.nearMiss.push(e.id);
  }
  if (!hits.length) return out;
  const blockedBy = hits.find((e) => e.neverAuto);
  if (blockedBy) {
    out.neverAuto = blockedBy.id;
    return out;
  }
  if (new Set(hits.map((e) => norm(e.answer))).size > 1) {
    out.ambiguous = hits.map((e) => e.id);
    return out;
  }
  out.match = hits[0];
  return out;
}
// [SCOPE 164 / T003] END

// [SCOPE 164 / T004] BEGIN — Hard-stop guard: blocker, hard-stop kind and never-auto beat a preference (FR-002)
/**
 * The one classifier reason a preference may override (FR-002, amended by DQ-02): 'unsure', which
 * covers "asks for approval" and "too short to judge". Every other reason always wins: security
 * (secrets included), client-data, money, legal-compliance, irreversible (data loss, DDL,
 * push/deploy), conflict and conversion-legacy-evidence. A failed ledger search is 'unsure' too,
 * but it still wins: the ledger comes before preferences and its answer is unknown (fail closed).
 */
export const OVERRIDABLE_REASONS = Object.freeze(['unsure']);

/** True when the verdict is a blocker whose every reason a preference may override. */
export function overridableBlocker(verdict) {
  const reasons = Array.isArray(verdict?.reasons) ? verdict.reasons : [];
  if (verdict?.class !== 'blocker' || !reasons.length) return false;
  return reasons.every((r) => OVERRIDABLE_REASONS.includes(r?.rule) && !/ledger search failed|empty or unparseable/i.test(String(r?.match ?? '')));
}

/**
 * The preferences tier's verdict for one question the ledger did not answer.
 *   verdict: the classifier's { class, reasons } for the question (SPEC-142 explain()).
 * Returns { kind, prefId, answer } when a preference answers, or { kind, prefId, blocked } when
 * one matched but may not answer, or { kind, prefId: null, blocked|null } when none matched.
 * A blocker wins (FR-002) unless its only reasons are approval/'unsure' (DQ-02); then the answer
 * carries overrode: 'unsure'. When a blocker wins, blockerRules lists its reasons' rules.
 */
export function preferenceAnswer(question, { verdict, entries } = {}) {
  const m = matchPreference(question, entries);
  const base = { kind: m.kind, prefId: m.match?.id ?? null, answer: null, blocked: null };
  if (m.hardStop) return { ...base, blocked: `hard stop: ${m.kind}` };
  if (m.neverAuto) return { ...base, prefId: m.neverAuto, blocked: `never-auto: ${m.neverAuto}` };
  if (m.ambiguous.length) return { ...base, blocked: `ambiguous: ${m.ambiguous.join(', ')} disagree` };
  if (!m.match) return { ...base, blocked: m.nearMiss.length ? `near miss: ${m.nearMiss.join(', ')}` : null };
  if (verdict?.class === 'assumption') return { ...base, answer: m.match.answer };
  if (overridableBlocker(verdict)) return { ...base, answer: m.match.answer, overrode: 'unsure' };
  const rules = [...new Set((Array.isArray(verdict?.reasons) ? verdict.reasons : []).map((r) => r?.rule).filter(Boolean))];
  return { ...base, blocked: 'classifier blocker wins', ...(rules.length ? { blockerRules: rules } : {}) };
}

/** The mode the tier runs in: decisions/settings.yaml preferences.mode, default off (FR-007). */
export function preferencesMode(root, read = readSettings) {
  try {
    const mode = read(root)?.preferences?.mode;
    return mode === 'observe' || mode === 'enforce' ? mode : 'off';
  } catch {
    return 'off';
  }
}
// [SCOPE 164 / T004] END

// [SCOPE 164 / T005] BEGIN — Answer history ~/.wxai/pref-answers.jsonl and per-kind counter (FR-004)
const ACCEPT_RE = /^(?:y|yes|ok|okay|approve|approved|agree|agreed|go|go ahead|recommended|as recommended|go with (?:the )?recommendation|accept|accepted)\.?$/i;
export const FOLLOWED = 'as recommended';

/** True when the owner's answer takes the recommendation. */
export function followsRecommendation(answer, recommendation) {
  const a = norm(answer);
  if (!a) return false;
  if (ACCEPT_RE.test(a)) return true;
  const r = norm(recommendation);
  return Boolean(r) && a === r;
}

/**
 * Append one owner answer to the history. Stored: kind, whether it followed the recommendation, and
 * the answer key (FOLLOWED, or the answer itself only when it names no project detail). No question
 * text is stored, so the home file never carries project data.
 */
export function recordAnswer({ question, kind, answer, recommendation, time } = {}, opts = {}) {
  const k = kind ?? kindOf(question);
  if (!k) return null;
  const followed = followsRecommendation(answer, recommendation);
  const own = norm(answer);
  const answerKey = followed ? FOLLOWED : own && !findProjectDetail(own).length ? own : 'withheld';
  const line = { time: time ?? new Date().toISOString(), event: 'answer', kind: k, answerKey, followed };
  const file = answersPath(opts);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(line)}\n`, 'utf8');
  return line;
}

export function readAnswers(opts = {}) {
  const file = answersPath(opts);
  if (!existsSync(file)) return [];
  const out = [];
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!raw.trim()) continue;
    try {
      const o = JSON.parse(raw);
      if (o && typeof o.kind === 'string') out.push(o);
    } catch {
      // a torn line is skipped
    }
  }
  return out;
}

/** Per kind: { total, byAnswer: {key: n}, neverPromote, asked, declined }. */
export function kindCounter(history) {
  const out = {};
  for (const h of Array.isArray(history) ? history : []) {
    const c = (out[h.kind] ??= { total: 0, byAnswer: {}, neverPromote: false, asked: false, declined: false });
    if (h.event === 'answer') {
      c.total += 1;
      c.byAnswer[h.answerKey] = (c.byAnswer[h.answerKey] ?? 0) + 1;
      if (!h.followed) c.neverPromote = true;
    } else if (h.event === 'promote-asked') c.asked = true;
    else if (h.event === 'promote-declined') {
      c.asked = true;
      c.declined = true;
    }
  }
  return out;
}
// [SCOPE 164 / T005] END

// [SCOPE 164 / T006] BEGIN — Promote-ask flow: 3 same answers ask once, decline remembered, write only after yes (FR-004)
export const PROMOTE_AFTER = 3;

/**
 * Kinds ready to be offered as a preference: at least PROMOTE_AFTER identical answers that all took
 * the recommendation, never asked before, not a hard stop, and no live rule for the kind yet.
 */
export function promoteCandidates(opts = {}) {
  const counts = kindCounter(opts.history ?? readAnswers(opts));
  const rules = opts.entries ?? readPreferences(opts).entries;
  const out = [];
  for (const [kind, c] of Object.entries(counts)) {
    if (HARD_STOP_KINDS.includes(kind) || c.neverPromote || c.asked) continue;
    if (rules.some((r) => !r.revoked && r.kind === kind)) continue;
    const n = c.byAnswer[FOLLOWED] ?? 0;
    if (n >= PROMOTE_AFTER) out.push({ kind, answer: FOLLOWED, count: n, pattern: KIND_RULES.find((r) => r.kind === kind)?.keyword ?? kind });
  }
  return out.sort((a, b) => a.kind.localeCompare(b.kind));
}

function appendHistory(event, opts) {
  const file = answersPath(opts);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(event)}\n`, 'utf8');
  return event;
}

/** G.O.D. asked the owner once about this kind: never asked again, and the ask is audited (FR-009). */
export function recordPromoteAsk(kind, opts = {}) {
  const ev = appendHistory({ time: new Date().toISOString(), event: 'promote-asked', kind }, opts);
  if (opts.root) logPrefEvent(opts.root, { outcome: 'pref-promote-ask', kind, prefId: null, session: opts.session ?? null });
  return ev;
}

/** The owner said no: remembered, never offered again. */
export function recordPromoteDecline(kind, opts = {}) {
  return appendHistory({ time: new Date().toISOString(), event: 'promote-declined', kind }, opts);
}

/** The owner said yes: the rule is written now, and only now. */
export function promoteKind(kind, approvedBy, opts = {}) {
  const c = kindCounter(opts.history ?? readAnswers(opts))[kind];
  if (!c || (c.byAnswer[FOLLOWED] ?? 0) < PROMOTE_AFTER || c.neverPromote) throw new Error(`refused: kind ${kind} has not been answered with the recommendation ${PROMOTE_AFTER} times without a change`);
  if (c.declined) throw new Error(`refused: the owner declined promoting ${kind}`);
  const rule = addPreference({
    kind,
    pattern: opts.pattern ?? KIND_RULES.find((r) => r.kind === kind)?.keyword ?? kind,
    answer: FOLLOWED,
    confidence: 'high',
    neverAuto: false,
    source: `answer history: ${c.byAnswer[FOLLOWED]} identical answers`,
    count: c.byAnswer[FOLLOWED],
  }, approvedBy, opts);
  appendHistory({ time: new Date().toISOString(), event: 'promote-accepted', kind, prefId: rule.id }, opts);
  return rule;
}
// [SCOPE 164 / T006] END

// [SCOPE 164 / T007] BEGIN — Audit entries in decisions/gate-log.jsonl (FR-009)
/**
 * One gate-log line for a preferences event: pref-promote-ask, pref-revoke, hook-continue (the
 * auto-answer itself is the gate's own line, outcome assumed:pref-NNNN). Every line carries time,
 * session, kind and the preference id. Never throws.
 */
export function logPrefEvent(root, { outcome, kind = null, prefId = null, session = null, intercept = 'preferences', ...extra } = {}) {
  return logOutcome(root, { time: new Date().toISOString(), session, intercept, outcome, kind, prefId, ...extra });
}

/** The gate-log outcome for an answer from a preference: P-0007 -> assumed:pref-0007. */
export function prefOutcome(prefId) {
  return `assumed:pref-${String(prefId).replace(/^P-/, '')}`;
}
// [SCOPE 164 / T007] END

// [SCOPE 164 / T008] BEGIN — /wxLedger prefs list and revoke by id (FR-009)
/** Rows for the list: id, kind, answer, count, never-auto, revoked. */
export function listPreferences(opts = {}) {
  return readPreferences(opts).entries.map((e) => ({ id: e.id, kind: e.kind, answer: e.answer, count: e.count, neverAuto: e.neverAuto, revoked: e.revoked }));
}

/** Revoke one rule by id on the owner's word. A revoked rule never answers again. */
export function revokePreference(id, approvedBy, opts = {}) {
  const refusal = ownerRefusal(approvedBy, opts.env ?? process.env);
  if (refusal) throw new Error(refusal);
  const file = preferencesPath(opts);
  if (!existsSync(file)) throw new Error(`no preference ${id}: ${file} does not exist`);
  const rule = withLock(file, () => {
    const { entries, error } = readPreferences(opts);
    if (error) throw new Error(`refused: the preferences file does not parse (${error})`);
    const hit = entries.find((e) => e.id === id);
    if (!hit) throw new Error(`no preference ${id}`);
    if (hit.revoked) throw new Error(`${id} is already revoked`);
    hit.revoked = true;
    hit.revokedAt = new Date().toISOString();
    hit.revokedBy = approvedBy.trim();
    writeAll(file, entries);
    return hit;
  });
  if (opts.root) logPrefEvent(opts.root, { outcome: 'pref-revoke', kind: rule.kind, prefId: rule.id, session: opts.session ?? null });
  return rule;
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else {
        out[key] = next;
        i++;
      }
    } else out._.push(a);
  }
  return out;
}

function runCli(argv) {
  const args = parseArgs(argv);
  const cmd = args._[0];
  const opts = { root: resolve(typeof args.root === 'string' ? args.root : process.cwd()), ...(typeof args.home === 'string' ? { home: args.home } : {}), session: typeof args.session === 'string' ? args.session : null };
  const who = typeof args['approved-by'] === 'string' ? args['approved-by'] : '';
  const out = (s) => process.stdout.write(`${s}\n`);
  const err = (s) => process.stderr.write(`${s}\n`);
  try {
    if (cmd === 'list') {
      const rows = listPreferences(opts);
      if (args.json) return out(JSON.stringify(rows, null, 2)), 0;
      out(`preferences: ${rows.length} rule${rows.length === 1 ? '' : 's'} in ${preferencesPath(opts)} (mode: ${preferencesMode(opts.root)})`);
      for (const r of rows) out(`  ${r.id}  ${r.kind}  answer: ${r.answer}  count: ${r.count}  never-auto: ${r.neverAuto ? 'yes' : 'no'}${r.revoked ? '  REVOKED' : ''}`);
      return 0;
    }
    if (cmd === 'revoke') {
      const id = args._[1];
      if (!id) return err('usage: prefs.mjs revoke <P-id> --approved-by <owner>'), 2;
      const r = revokePreference(id, who, opts);
      out(JSON.stringify({ ok: true, revoked: r.id, kind: r.kind }));
      return 0;
    }
    if (cmd === 'add') {
      if (typeof args.file !== 'string') return err('usage: prefs.mjs add --file <rule.json> --approved-by <owner>'), 2;
      const rule = JSON.parse(readFileSync(resolve(args.file), 'utf8').replace(/^﻿/, ''));
      const list = Array.isArray(rule) ? rule : [rule];
      const ids = list.map((r) => addPreference(r, who, opts).id);
      out(JSON.stringify({ ok: true, ids }));
      return 0;
    }
    if (cmd === 'check') {
      const { entries, error, file } = readPreferences(opts);
      if (error) return err(`preferences FAILED to parse: ${error}`), 1;
      const problems = entries.flatMap((e) => validatePreference(e).map((p) => `${e.id ?? '?'}: ${p}`));
      if (!problems.length) return out(`preferences ok: ${entries.length} rule${entries.length === 1 ? '' : 's'} in ${file}`), 0;
      for (const p of problems) err(`  ${p}`);
      return 1;
    }
    if (cmd === 'candidates') return out(JSON.stringify(promoteCandidates(opts), null, 2)), 0;
    if (cmd === 'record') {
      if (typeof args.answer !== 'string' || (typeof args.kind !== 'string' && typeof args.question !== 'string')) return err('usage: prefs.mjs record --kind <slug>|--question <text> --answer <text> [--recommendation <text>]'), 2;
      if (preferencesMode(opts.root) === 'off') return out(JSON.stringify({ ok: true, recorded: false, reason: 'preferences.mode is off' })), 0;
      const line = recordAnswer({ kind: typeof args.kind === 'string' ? args.kind : undefined, question: typeof args.question === 'string' ? args.question : undefined, answer: args.answer, recommendation: typeof args.recommendation === 'string' ? args.recommendation : '' }, opts);
      return out(JSON.stringify({ ok: true, recorded: Boolean(line), ...(line ?? {}) })), 0;
    }
    if (cmd === 'promote-asked' || cmd === 'decline' || cmd === 'promote') {
      if (typeof args.kind !== 'string') return err(`usage: prefs.mjs ${cmd} --kind <slug>`), 2;
      if (cmd === 'promote-asked') return out(JSON.stringify(recordPromoteAsk(args.kind, opts))), 0;
      if (cmd === 'decline') return out(JSON.stringify(recordPromoteDecline(args.kind, opts))), 0;
      const r = promoteKind(args.kind, who, { ...opts, ...(typeof args.pattern === 'string' ? { pattern: args.pattern } : {}) });
      return out(JSON.stringify({ ok: true, id: r.id, kind: r.kind })), 0;
    }
    if (cmd === 'kind') return out(String(kindOf(args._.slice(1).join(' ')))), 0;
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e)), 1;
  }
  err('usage: prefs.mjs list [--json] | revoke <P-id> --approved-by <owner> | add --file <rule.json> --approved-by <owner> | check | candidates | promote-asked|decline|promote --kind <slug> [--approved-by <owner>] | kind <question>');
  return 2;
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('_wxAI/askgate/prefs.mjs')) {
  process.exitCode = runCli(process.argv.slice(2));
}

export { runCli as _runCli };
// [SCOPE 164 / T008] END
