#!/usr/bin/env node
// The batched forks pass (SPEC-164 FR-005).
//
// In a --create run, before the build, G.O.D. lists every fork it can foresee from the spec, plan
// and tasks as ONE numbered list, recommendation first. The owner answers once. Each answer becomes
// an owner-approved ledger entry (through ledger.mjs appendEntry, the only ledger writer), so the
// Ask Gate answers that question from the ledger for the rest of the run.
//
//   node _wxAI/askgate/forks.mjs list  --file <forks.json>
//   node _wxAI/askgate/forks.mjs apply --file <forks.json> --reply "<owner reply>" --approved-by <owner> [--root <dir>] [--dry-run]
//   node _wxAI/askgate/forks.mjs apply --file <answers.json> --approved-by <owner> [--root <dir>] [--dry-run]
//
// forks.json:   { "scope": "SCOPE-164", "source": "forks pass", "forks": [ { "question", "recommendation", "options"?: [..], "rationale"? } ] }
// answers.json: the same shape, each fork carrying the owner's "decision".
// A reply covers the whole list: "all recommended", or numbered answers ("1 recommended; 3: use B"),
// with "rest recommended" filling the others. A fork the reply leaves open is not written: it stays a
// question for the decision queue (fail closed).
//
// Owner path only: refused under WXAI_WORKER=1, with an empty --approved-by, or an agent approver.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AGENT_APPROVERS, appendEntry, readLedger } from './ledger.mjs';

// [SCOPE 164 / T010] BEGIN — Batched forks pass: one numbered list, one owner reply, owner-approved ledger entries (FR-005)
const RECOMMENDED_RE = /^(?:rec(?:ommended)?|as recommended|yes|y|ok|okay|agree[d]?|go|default)\.?$/i;
const ALL_RE = /\b(?:all|everything)\s+(?:as\s+)?recommended\b/i;
const REST_RE = /\b(?:rest|others|remaining|the rest)\s+(?:as\s+)?recommended\b/i;

/** Refusal text when the caller is not the owner path, else null. */
export function forksRefusal(approvedBy, env = process.env) {
  if (env.WXAI_WORKER === '1') return 'refused: workers may not write the ledger (owner path only)';
  if (typeof approvedBy !== 'string' || !approvedBy.trim()) return 'refused: --approved-by must name the owner';
  if (AGENT_APPROVERS.includes(approvedBy.trim().toLowerCase())) return `refused: ${approvedBy} is an agent; only the owner's reply writes the ledger`;
  return null;
}

/** The forks as one numbered list, recommendation first, ready to show the owner. */
export function renderForks(forks) {
  const lines = (forks ?? []).map((f, i) => {
    const others = (f.options ?? []).filter((o) => o !== f.recommendation);
    const alt = others.length ? ` (or: ${others.join(' / ')})` : '';
    return `${i + 1}. ${f.question}\n   Recommended: ${f.recommendation}${alt}`;
  });
  lines.push('', 'Answer once: "all recommended", or by number ("2: <answer>; rest recommended").');
  return lines.join('\n');
}

/**
 * Read the owner's one reply against the list. Returns { answers: [{ n, decision, followed }], open: [n] }.
 * A number the reply names gets that answer ("recommended" means the recommendation); "all
 * recommended" or "rest recommended" fills every fork not named. Anything else stays open.
 */
export function parseReply(forks, reply) {
  const text = String(reply ?? '').trim();
  const named = new Map();
  for (const part of text.split(/[;\n]|,(?=\s*\d+\s*[:.)=-])/)) {
    const m = /^\s*#?(\d+)\s*[:.)=-]?\s*(.*?)\s*$/.exec(part);
    if (!m) continue;
    const n = Number(m[1]);
    if (n >= 1 && n <= forks.length && m[2]) named.set(n, m[2]);
  }
  const fillRest = ALL_RE.test(text) || REST_RE.test(text) || (named.size === 0 && RECOMMENDED_RE.test(text));
  const answers = [];
  const open = [];
  forks.forEach((f, i) => {
    const n = i + 1;
    const said = named.get(n);
    if (said !== undefined) {
      const followed = RECOMMENDED_RE.test(said);
      answers.push({ n, decision: followed ? f.recommendation : said, followed });
    } else if (fillRest && f.recommendation) answers.push({ n, decision: f.recommendation, followed: true });
    else open.push(n);
  });
  return { answers, open };
}

const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

/** The newest entry for this scope and question that no later entry supersedes, or null. */
export function liveEntryFor(entries, scope, question) {
  const list = entries ?? [];
  const hits = list.filter((e) => norm(e?.scope) === norm(scope) && norm(e?.question) === norm(question));
  for (let i = hits.length - 1; i >= 0; i--) {
    if (!list.some((o) => o?.supersedes === hits[i].id)) return hits[i];
  }
  return null;
}

/** The ledger entry for one answered fork. */
export function forkEntry(fork, decision, { scope, source, date }) {
  return {
    scope: fork.scope ?? scope,
    question: fork.question,
    decision,
    rationale: fork.rationale ?? (decision === fork.recommendation ? 'owner accepted the recommendation in the forks pass' : 'owner answer in the forks pass'),
    kind: 'Agreed',
    evidence: 'confirmed',
    source: `${source ?? 'forks pass'} ${date}`.trim(),
  };
}

/**
 * Write the answered forks to the ledger. Returns { written: [{ n, id }], skipped: [{ n, reason }], open: [n] }.
 * Nothing is written when the caller is refused; a duplicate the ledger refuses is reported, not fatal.
 */
export function applyForks({ root, plan, reply, approvedBy, dryRun = false, env = process.env, date = new Date().toISOString().slice(0, 10) }) {
  const refusal = forksRefusal(approvedBy, env);
  if (refusal) throw new Error(refusal);
  const forks = Array.isArray(plan?.forks) ? plan.forks : [];
  if (!forks.length) throw new Error('no forks: the file must hold { "forks": [ ... ] }');
  const scope = plan.scope;
  const parsed = reply !== undefined
    ? parseReply(forks, reply)
    : {
        answers: forks.flatMap((f, i) => (typeof f.decision === 'string' && f.decision.trim() ? [{ n: i + 1, decision: f.decision.trim(), followed: f.decision.trim() === f.recommendation }] : [])),
        open: forks.flatMap((f, i) => (typeof f.decision === 'string' && f.decision.trim() ? [] : [i + 1])),
      };
  const written = [];
  const skipped = [];
  const existing = readLedger(root);
  for (const a of parsed.answers) {
    const fork = forks[a.n - 1];
    if (!(fork.scope ?? scope)) {
      skipped.push({ n: a.n, reason: 'no scope: set "scope" on the file or the fork' });
      continue;
    }
    const entry = forkEntry(fork, a.decision, { scope, source: plan.source, date });
    // A later pass that answers the same question differently supersedes the live entry, so the
    // ledger never holds two live answers to one question.
    const prior = liveEntryFor(existing, entry.scope, entry.question);
    if (prior && norm(prior.decision) === norm(entry.decision)) {
      skipped.push({ n: a.n, reason: `already answered: ${prior.id}` });
      continue;
    }
    if (prior) entry.supersedes = prior.id;
    if (dryRun) {
      written.push({ n: a.n, id: null, entry });
      continue;
    }
    try {
      const built = appendEntry(root, entry, approvedBy);
      existing.push(built);
      written.push({ n: a.n, id: built.id, ...(built.supersedes ? { supersedes: built.supersedes } : {}) });
    } catch (e) {
      skipped.push({ n: a.n, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return { written, skipped, open: parsed.open };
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

export function runForksCli(argv, env = process.env) {
  const args = parseArgs(argv);
  const cmd = args._[0];
  const out = (s) => process.stdout.write(`${s}\n`);
  const err = (s) => process.stderr.write(`${s}\n`);
  if ((cmd !== 'list' && cmd !== 'apply') || typeof args.file !== 'string') {
    err('usage: forks.mjs list --file <forks.json> | apply --file <forks.json> [--reply "<owner reply>"] --approved-by <owner> [--root <dir>] [--dry-run]');
    return 2;
  }
  try {
    const plan = JSON.parse(readFileSync(resolve(args.file), 'utf8').replace(/^﻿/, ''));
    if (cmd === 'list') return out(renderForks(plan.forks ?? [])), 0;
    const result = applyForks({
      root: resolve(typeof args.root === 'string' ? args.root : process.cwd()),
      plan,
      reply: typeof args.reply === 'string' ? args.reply : undefined,
      approvedBy: typeof args['approved-by'] === 'string' ? args['approved-by'] : '',
      dryRun: args['dry-run'] === true,
      env,
    });
    out(JSON.stringify({ ok: true, ...result }));
    return 0;
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    return 1;
  }
}
// [SCOPE 164 / T010] END

if (process.argv[1]?.replace(/\\/g, '/').endsWith('_wxAI/askgate/forks.mjs')) {
  process.exitCode = runForksCli(process.argv.slice(2));
}
