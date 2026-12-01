// Project Reference data-out scrub and consumer opt-in (SCOPE-162 / SPEC-162 FR-010).
//
// Before anything leaves the machine to be embedded, each item is:
//
//   1. its index text only: a doc chunk, or a code symbol record (kind, name, signature line,
//      path, fence links) as `entryText` builds it; never a function body or a source file
//   2. scrubbed with `redactSecrets` plus an email pattern
//   3. checked again; an item that still matches, or is over the per-item cap, is not sent and
//      stays keyword-only
//
// `redactSecrets` is the SCOPE-155 masker in `wxkanban-agent/apps/remote-bridge/src/redact.ts`.
// That file is TypeScript, and its only plain-JS form is a build output (`wxkanban-agent/dist/
// redact.cjs`, git-ignored, missing until the agent is built), so the kit cannot reach it with no
// node_modules. The rules are mirrored here, same names, same order, same masks;
// `tests/unit/ref/scrub.test.ts` holds a parity test against the TypeScript source.
//
// Sending to the hosted embed tool is on for wxKanban itself and off for every consumer until
// `.wxai/project.json` opts in with `"ref": { "sendHosted": true }`. wxKanban is recognized by
// its project ID: the `projectId` field of `.wxkanban-project.json` (or WXKANBAN_PROJECT_ID),
// read through the Change Impact engine's `projectIdFor`. `.wxai/project.json` holds no
// project identity field, so it cannot say which project it is.
//
// Plain .mjs, node built-ins only: the kit ships without node_modules.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { projectIdFor } from '../../impact/lib/agreement.mjs';
import { entryText } from './store.mjs';

// [SCOPE 162 / T009] BEGIN — Mirror of redactSecrets (SCOPE-155 redact.ts): mask, never block
export const REDACTED = '[redacted]';

/** Same names, order and masks as MASK_RULES in redact.ts. Quotes and slashes are hex escapes. */
export const MASK_RULES = Object.freeze([
  {
    name: 'private-key',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    mask: () => REDACTED,
  },
  {
    name: 'connection-string',
    re: /\b[a-z][a-z0-9+.-]{1,20}:\x2f\x2f[^\s:@\x2f]*:[^\s@\x2f]+@[^\s\x27\x22\x60<>)]+/gi,
    mask: () => REDACTED,
  },
  {
    name: 'bearer',
    re: /\bBearer\s+[A-Za-z0-9._~+\x2f=-]{8,}/g,
    mask: () => `Bearer ${REDACTED}`,
  },
  {
    name: 'assignment',
    re: /\b([A-Za-z0-9_-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)[A-Za-z0-9_-]*)(\s*[:=]\s*)(\x22[^\x22\n]*\x22|\x27[^\x27\n]*\x27|[^\s,;]+)/gi,
    mask: (_m, name, sep) => `${name}${sep}${REDACTED}`,
  },
  { name: 'yca-token', re: /\byca_[A-Za-z0-9_-]{6,}/g, mask: () => REDACTED },
  {
    name: 'prefixed-key',
    re: /\b(?:sk-[A-Za-z0-9_-]{16,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g,
    mask: () => REDACTED,
  },
  {
    name: 'opaque-token',
    re: /\b(?=[A-Za-z0-9_-]{32,}\b)(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{32,}\b/g,
    mask: () => REDACTED,
  },
]);

function applyRules(text, rules) {
  let masked = 0;
  let out = String(text ?? '');
  for (const rule of rules) {
    out = out.replace(rule.re, (match, ...rest) => {
      // A match that is already only the mask (or a label plus the mask) is not a new secret.
      if (match === REDACTED) return match;
      const groups = rest.filter((g) => typeof g === 'string');
      const replaced = rule.mask(match, ...groups);
      if (replaced !== match) masked += 1;
      return replaced;
    });
  }
  return { text: out, masked };
}

/** Mask secrets in `text`, exactly as redact.ts does. Returns { text, masked }. */
export function redactSecrets(text) {
  return applyRules(text, MASK_RULES);
}
// [SCOPE 162 / T009] END

// [SCOPE 162 / T009] BEGIN — Email pattern and the full scrub
export const EMAIL_RULE = Object.freeze({
  name: 'email',
  re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g,
  mask: () => REDACTED,
});

/** redactSecrets, then the email pattern. Returns { text, masked }. */
export function scrubText(text) {
  const secrets = redactSecrets(text);
  const emails = applyRules(secrets.text, [EMAIL_RULE]);
  return { text: emails.text, masked: secrets.masked + emails.masked };
}
// [SCOPE 162 / T009] END

// [SCOPE 162 / T009] BEGIN — Scrub one outgoing item
/** Largest item text in bytes the embed tool accepts (spec-time ruling 2: 8 KB). */
export const ITEM_MAX_BYTES = 8 * 1024;

/**
 * The scrubbed form of one index entry, ready to send, or why it stays keyword-only.
 * Returns { send: true, id, hash, text, masked } or { send: false, id, hash, reason }.
 * The text is the entry's index text only (`entryText`): a doc chunk or a symbol record.
 */
export function scrubItem(entry) {
  const id = entry?.id ?? null;
  const hash = entry?.hash ?? null;
  if (!entry || (entry.type !== 'code' && entry.type !== 'doc')) return { send: false, id, hash, reason: 'not an index entry' };
  if (entry.type === 'code' && ('body' in entry || 'source' in entry)) return { send: false, id, hash, reason: 'carries a body' };
  const first = scrubText(entryText(entry));
  const again = scrubText(first.text);
  if (again.masked > 0) return { send: false, id, hash, reason: 'still matches a secret or email pattern' };
  if (Buffer.byteLength(first.text, 'utf8') > ITEM_MAX_BYTES) return { send: false, id, hash, reason: 'over the per-item size cap' };
  if (!first.text.trim()) return { send: false, id, hash, reason: 'empty' };
  return { send: true, id, hash, text: first.text, masked: first.masked };
}

/** Scrub a list of entries: { items: [sendable], kept: [{ id, reason }] }. */
export function scrubItems(entries) {
  const items = [];
  const kept = [];
  for (const e of entries) {
    const r = scrubItem(e);
    if (r.send) items.push(r);
    else kept.push({ id: r.id, hash: r.hash, reason: r.reason });
  }
  return { items, kept };
}
// [SCOPE 162 / T009] END

// [SCOPE 162 / T009] BEGIN — Settings in .wxai/project.json and the consumer opt-in
/** wxKanban's own project ID, the `projectId` of its `.wxkanban-project.json`. */
export const WXKANBAN_PROJECT_ID = 'ba924193-0335-4080-9fa6-33cd6b81300a';

export const VECTOR_SOURCES = Object.freeze(['hosted', 'selfhosted', 'off']);

/**
 * The `ref` block of `.wxai/project.json`, with defaults:
 *   vectors      'hosted' (default) | 'selfhosted' (local Ollama) | 'off'
 *   sendHosted   true | false | undefined (undefined = the per-project default)
 *   ollamaUrl, ollamaModel   for 'selfhosted'
 */
export function refSettings(root) {
  let ref = {};
  try {
    const parsed = JSON.parse(readFileSync(join(root, '.wxai', 'project.json'), 'utf8'))?.ref;
    if (parsed && typeof parsed === 'object') ref = parsed;
  } catch {
    /* no project.json: defaults */
  }
  const vectors = VECTOR_SOURCES.includes(ref.vectors) ? ref.vectors : 'hosted';
  return {
    vectors,
    sendHosted: typeof ref.sendHosted === 'boolean' ? ref.sendHosted : undefined,
    ollamaUrl: typeof ref.ollamaUrl === 'string' && ref.ollamaUrl ? ref.ollamaUrl : undefined,
    ollamaModel: typeof ref.ollamaModel === 'string' && ref.ollamaModel ? ref.ollamaModel : undefined,
  };
}

/**
 * May index items be sent to the hosted embed tool? On for wxKanban, off for a consumer until
 * `.wxai/project.json` sets `ref.sendHosted: true`; an explicit false turns it off anywhere.
 * Returns { allowed, reason }. `projectId` is injectable for tests.
 */
export function hostedSendAllowed(root, { settings = refSettings(root), projectId = projectIdFor(root) } = {}) {
  if (settings.sendHosted === true) return { allowed: true, reason: 'opted in by .wxai/project.json ref.sendHosted' };
  if (settings.sendHosted === false) return { allowed: false, reason: 'off by .wxai/project.json ref.sendHosted' };
  if (projectId === WXKANBAN_PROJECT_ID) return { allowed: true, reason: 'on for wxKanban' };
  return { allowed: false, reason: 'not opted in: set "ref": { "sendHosted": true } in .wxai/project.json' };
}
// [SCOPE 162 / T009] END
