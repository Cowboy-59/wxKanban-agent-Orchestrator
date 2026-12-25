#!/usr/bin/env node
// [SCOPE 143 / T025] BEGIN — Stop / SessionStart hook entry that forwards agent runs, detached (FR-003)
// Forward hook entry (SPEC-143 T025, FR-003). Registered for Stop (session end) and SessionStart
// (catch-up for anything a dead network left behind). Reads and discards the hook JSON, starts
// forward.mjs DETACHED and exits at once, so the session never waits on the network. Exits 0.
// On Stop the forward waits a few seconds first, so the capture worker started by the same Stop
// event has written its record. Plain Node ESM, no dependencies.

import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveTarget, readPendingStats } from './forward.mjs';
import { agentRunsSetting } from './token-store.mjs';

const STOP_DELAY_MS = 5000;

const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  try {
    let input = {};
    try { input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* no input: still forward */ }
    const event = input.hook_event_name;
    if (event && !['Stop', 'SessionStart'].includes(event)) return;
    const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
    // [SCOPE 143 / T042] BEGIN — sending switched off: no line and no forward; the capture hooks still log (FR-029)
    const sending = agentRunsSetting(root);
    if (sending === 'off') return;
    if (sending === 'unreadable') {
      process.stdout.write('.wxai/project.json is not valid JSON; agent runs are not sent until it is repaired.\n');
      return;
    }
    // [SCOPE 143 / T042] END
    // [SCOPE 143 / T035] BEGIN — a missing token is reported, never silent (FR-024). Only the fact
    // that nothing is configured and how many records are waiting; never a token value.
    // MODIFIED-BY: [SCOPE 143 / T042] — names kit:store-token in full (FR-031)
    try {
      const { source } = resolveTarget(root);
      if (!source) {
        const { pending } = readPendingStats(root);
        process.stdout.write(`No agent-run token is stored for this project; ${pending} record(s) waiting to send. Run wxkanban-agent kit:store-token to store the configured token and send them.\n`);
      }
      // [SCOPE 143 / T040] BEGIN — a refused token is shown with its status and the waiting count (FR-032)
      else {
        const { pending, refused } = readPendingStats(root);
        if (refused) process.stdout.write(`The stored agent-run token was refused (HTTP ${refused}); ${pending} record(s) waiting to send. Run wxkanban-agent kit:configure --token-stdin to give a new token, or wxkanban-agent kit:store-token to store the configured one.\n`);
      }
      // [SCOPE 143 / T040] END
    } catch { /* this visibility line must never break a session */ }
    // [SCOPE 143 / T035] END
    const script = join(dirname(fileURLToPath(import.meta.url)), 'forward.mjs');
    const args = [script, '--root', root, ...(event === 'Stop' ? ['--delay', String(STOP_DELAY_MS)] : [])];
    // Detached and unref'd: on Windows a non-detached child dies with the hook's process job.
    const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true, cwd: root });
    child.unref();
  } catch { /* forwarding must never break a session */ }
});
// [SCOPE 143 / T025] END
