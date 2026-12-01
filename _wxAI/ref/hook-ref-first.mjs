#!/usr/bin/env node
// Reference-first PreToolUse hook (SCOPE-162 / SPEC-162 FR-021, Amendment D).
//
// In a session that has not run `ref` yet, the first search (Grep, Glob, or a Bash command that
// starts with grep / rg / find / git grep) is refused once with a message to query the Project
// Reference first. The next search goes through. A `ref` call marks the session and nothing is
// refused after it.
//
// No opinion (no output, exit 0) when the project has no index, when WXKANBAN_REF_FIRST=off, or on
// any error: this hook fails open, it never stops work.
//
// State: .wxai/ref-first.json { sessions: { <session_id>: { ref, nudged, at } } }, newest 200 kept.
//
// Plain .mjs, node built-ins only: the kit ships without node_modules.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { atomicWriteFile } from './lib/atomic.mjs';

// [SCOPE 162 / T028] BEGIN — Reference-first hook: what is a search, what is a ref call (FR-021)
export const REF_FIRST_ENV = 'WXKANBAN_REF_FIRST';
export const STATE_REL = '.wxai/ref-first.json';
export const INDEX_FILE_REL = '.wxai/ref-index/entries.json';
export const MAX_SESSIONS = 200;

export const NUDGE_MESSAGE =
  'Reference first (SCOPE-162): this session has not queried the Project Reference yet. Run ' +
  '`node _wxAI/ref/ref.mjs "<your question or symbol>"` (or the wxkanban-ref MCP tool `ref`) and read only the ' +
  'cited lines. Grep/Glob is right for an exact string (error text, literal, env var name, fence label) or after ' +
  'ref exits 3 or 4: if so, send this search again and it will go through.';

const SEARCH_TOOLS = new Set(['Grep', 'Glob']);
const REF_BASH_RE = /(?:wxkanban-agent\s+ref\b|_wxAI[\\/]ref[\\/]ref\.mjs)/;
// A search is grep/rg/find/git grep at the start of a command segment; after a pipe it is a filter.
const BASH_SEARCH_RE = /(?:^|&&|\|\||;|\n|\$\()\s*(?:sudo\s+)?(?:grep|egrep|fgrep|rg|find|git\s+grep)(?:\s|$)/;

/** True for a call to the Project Reference: the MCP ref tool or a Bash ref command. */
export function isRefCall(toolName, toolInput) {
  if (/(?:^|__)ref$/.test(String(toolName ?? ''))) return true;
  return toolName === 'Bash' && REF_BASH_RE.test(String(toolInput?.command ?? ''));
}

/** True for a search the rule covers: Grep, Glob, or a Bash command starting with a search. */
export function isSearchCall(toolName, toolInput) {
  if (SEARCH_TOOLS.has(toolName)) return true;
  if (toolName !== 'Bash') return false;
  const cmd = String(toolInput?.command ?? '');
  return !REF_BASH_RE.test(cmd) && BASH_SEARCH_RE.test(cmd);
}
// [SCOPE 162 / T028] END

// [SCOPE 162 / T028] BEGIN — Reference-first hook: per-session decision and state (FR-021)
function readState(root) {
  const file = join(root, STATE_REL);
  if (!existsSync(file)) return { sessions: {} };
  try {
    const s = JSON.parse(readFileSync(file, 'utf8'));
    return s && typeof s.sessions === 'object' && s.sessions ? s : { sessions: {} };
  } catch {
    return { sessions: {} };
  }
}

function writeState(root, state) {
  const entries = Object.entries(state.sessions).sort((a, b) => (b[1]?.at ?? 0) - (a[1]?.at ?? 0)).slice(0, MAX_SESSIONS);
  atomicWriteFile(join(root, STATE_REL), JSON.stringify({ sessions: Object.fromEntries(entries) }) + '\n');
}

const deny = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });

/**
 * Decide one PreToolUse call. Returns the deny JSON, or null for no opinion.
 * `env` and `now` are test seams.
 */
export function decide(root, input, { env = process.env, now = Date.now } = {}) {
  if (String(env[REF_FIRST_ENV] ?? '').toLowerCase() === 'off') return null;
  if (!existsSync(join(root, INDEX_FILE_REL))) return null;
  const sessionId = input?.session_id;
  if (!sessionId) return null;
  const toolName = input.tool_name;
  const toolInput = input.tool_input ?? {};
  const ref = isRefCall(toolName, toolInput);
  const search = !ref && isSearchCall(toolName, toolInput);
  if (!ref && !search) return null;
  const state = readState(root);
  const s = state.sessions[sessionId] ?? { ref: false, nudged: false };
  if (ref) {
    if (!s.ref) {
      state.sessions[sessionId] = { ...s, ref: true, at: now() };
      writeState(root, state);
    }
    return null;
  }
  if (s.ref || s.nudged) return null;
  state.sessions[sessionId] = { ...s, nudged: true, at: now() };
  writeState(root, state);
  return deny(NUDGE_MESSAGE);
}
// [SCOPE 162 / T028] END

// [SCOPE 162 / T028] BEGIN — Reference-first hook entry point: stdin JSON in, decision JSON out (FR-021)
async function main() {
  try {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    const input = JSON.parse(raw);
    const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
    const out = decide(root, input);
    if (out) process.stdout.write(JSON.stringify(out));
  } catch {
    // fail open: no opinion
  }
  process.exit(0);
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('_wxAI/ref/hook-ref-first.mjs')) main();
// [SCOPE 162 / T028] END
