#!/usr/bin/env node
// [SCOPE 165 / T012] BEGIN — the idle watcher: one background command that exits on Inbox arrival (FR-007)
//
//   node _wxAI/remote/session-inbox-watch.mjs --session <session id> [--root <project root>]
//
// Run by the Developer Session as one background Bash command (the Stop hook asks for it). It
// polls the Session Inbox every second. While the session is idle it takes the oldest instruction
// (the same exactly-once rename the Stop hook uses), marks the session working, prints the
// instruction and exits: the exit re-invokes the idle session (spike R-1). While the session is
// working it takes nothing: the Stop hook delivers at turn end (FR-006). It exits quietly when
// another session takes the claim, and after 12 hours. Plain Node ESM, no dependencies.

import { unlinkSync, readFileSync } from 'node:fs';
import {
  deliveredRecord,
  instructionState,
  readClaim,
  readState,
  renderInstruction,
  sessionPaths,
  takeOldest,
  watcherAlive,
  writeAtomic,
  writeOutbox,
  writeState,
} from './session-inbox-lib.mjs';

const POLL_MS = 1000;
const MAX_MS = 12 * 60 * 60 * 1000;

function arg(name) {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
}

const sessionId = arg('--session');
const root = arg('--root') || process.env.CLAUDE_PROJECT_DIR || process.cwd();
if (!sessionId) {
  process.stdout.write('Session Inbox watcher: --session <id> is required. Nothing is watched.\n');
  process.exit(0);
}
const paths = sessionPaths(root);
if (watcherAlive(root, sessionId)) {
  process.stdout.write('Session Inbox watcher is already running for this session. Nothing to do.\n');
  process.exit(0);
}
writeAtomic(paths.watcher, `${JSON.stringify({ pid: process.pid, sessionId, at: new Date().toISOString() })}\n`, paths.inbox);

function release() {
  try {
    const w = JSON.parse(readFileSync(paths.watcher, 'utf8'));
    if (w.pid === process.pid) unlinkSync(paths.watcher);
  } catch { /* gone already */ }
}

function finish(text) {
  release();
  process.stdout.write(`${text}\n`);
  process.exit(0);
}

const started = Date.now();
// DQ-09: a helper or resumed prompt can rewrite the claim for a moment. Stop only when another session
// still holds it after CLAIM_GRACE_TICKS polls in a row, so a passing overwrite never kills the watcher.
const CLAIM_GRACE_TICKS = 5;
let lostClaimTicks = 0;
function tick() {
  try {
    if (readClaim(root) !== sessionId) {
      lostClaimTicks += 1;
      if (lostClaimTicks >= CLAIM_GRACE_TICKS) return finish('Session Inbox watcher stopped: another session now takes room instructions.');
      return;
    }
    lostClaimTicks = 0;
    if (Date.now() - started > MAX_MS) return finish('Session Inbox watcher stopped after 12 hours. The next turn end arms it again.');
    const state = readState(root);
    if (state && state.sessionId === sessionId && state.state === 'working') return;
    const instruction = takeOldest(root);
    if (!instruction) return;
    writeState(root, instructionState(instruction, sessionId));
    try { writeOutbox(root, deliveredRecord(instruction, sessionId)); } catch { /* audit row lost, delivery stands */ }
    finish(renderInstruction(instruction));
  } catch { /* try again next tick */ }
}
process.on('SIGTERM', () => { release(); process.exit(0); });
process.on('SIGINT', () => { release(); process.exit(0); });
tick();
setInterval(tick, POLL_MS);
// [SCOPE 165 / T012] END
