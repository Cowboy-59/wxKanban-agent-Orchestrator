#!/usr/bin/env node
// Context Engine, SessionStart hook (start-up, resume, clear, compaction). SCOPE-093 FR-015.
// Engine on: checks the engine's files and the hook behaviors it relies on (FR-026), records which
// session runs in this working tree, and puts the state file back (FR-016). Engine off: one line says so.

import { commandFallback, fallbackPhrase } from '../fallback.mjs';
import { forgetAreas } from '../first-touch.mjs';
import { runHook } from '../hook-io.mjs';
import { logRow } from '../log.mjs';
import { otherCopies } from '../once.mjs';
import { removeExpired } from '../originals.mjs';
import { checkPrivateHome, cliCommand, sessionDir } from '../paths.mjs';
import { BEHAVIORS, probe, probeNotice } from '../probe.mjs';
import { takeRequest } from '../restart.mjs';
import { lastSession, readLimits, readSwitches, recordSession, setGuard } from '../settings.mjs';
import { damagedNotice, oldSnapshotHook, restoredText } from '../state.mjs';
import { keepStatus } from '../status.mjs';
import { changedFiles } from '../tamper.mjs';

// [SCOPE 093 / T012] BEGIN — the one-line notice, by the switch that turned the engine off
// MODIFIED-BY [SCOPE 093 / T033] — names the command as it is called in this repo
const OFF_NOTICE = {
  project: (cli) => `Context engine is off for this project. Turn it on: ${cli} on`,
  session: (cli) => `Context engine is off for this session. Turn it on: ${cli} on --session`,
  environment: () => 'Context engine is off for this session (WXAI_ENGINE=off at launch).',
};
// [SCOPE 093 / T012] END

// [SCOPE 093 / T013] BEGIN — a step that may fail without losing the notice
function attempt(step) {
  try {
    step();
  } catch {
    /* storage is not writable: the notice still goes out */
  }
}
// [SCOPE 093 / T013] END

// [SCOPE 093 / T013] BEGIN — file check and behavior probe: one line and one log row per failed check
// MODIFIED-BY [SCOPE 093 / T023] — the fallback when a tool result can no longer be replaced
// MODIFIED-BY [SCOPE 093 / T033] — both copies of the engine
// MODIFIED-BY [SCOPE 093 / T040] — a failing probe does not lose the file check; notices found before a failure are kept
function check(root, sessionId, transcript, notices) {
  // With two copies installed either one may act on a later call, so both are checked.
  const changed = [changedFiles(), ...otherCopies(root).map((dir) => changedFiles(dir))].flat();
  if (changed.length) {
    notices.push(`Context engine: ${changed.length} engine file(s) differ from the kit release (${changed.slice(0, 3).join(', ')}${changed.length > 3 ? ', ...' : ''}). The trim is off for this session.`);
    attempt(() => logRow(root, 'tamper', { files: changed.length }, { sessionId }));
  }
  let failed = [];
  attempt(() => {
    failed = probe().failed;
  });
  if (sessionId) attempt(() => setGuard(root, sessionId, changed.length ? 'tamper' : failed.includes('replace') ? 'probe' : null));
  let advice = null;
  if (failed.length) {
    // With the trim off by a switch or by changed files, results pass whole and there is no fallback.
    const fallback = readSwitches(root, { sessionId }).trimOffBy === 'probe';
    const { trimLimit: limit } = readLimits(root);
    notices.push(probeNotice(failed, { replace: fallback ? fallbackPhrase(failed, limit) : null }));
    attempt(() => logRow(root, 'probe', Object.fromEntries(Object.keys(BEHAVIORS).map((n) => [n, failed.includes(n) ? 'failed' : 'ok'])), { sessionId }));
    if (fallback) {
      attempt(() => {
        advice = commandFallback(root, { sessionId, transcript, limit });
      });
    }
  }
  return advice;
}
// [SCOPE 093 / T013] END

// [SCOPE 093 / T015] BEGIN — one line about an older snapshot hook; the owner removes it, not the engine
const OLD_SNAPSHOT_NOTICE = 'Context engine: an older snapshot-before-compaction hook is still in your global Claude settings. The engine now does its job; you can remove it there.';
// [SCOPE 093 / T015] END

// [SCOPE 093 / T020] BEGIN — saved originals go once Claude Code has removed their session's transcript, engine on or off
// MODIFIED-BY [SCOPE 093 / T040] — on Windows the folder they are in is checked first
function retention(root, sessionId) {
  attempt(() => checkPrivateHome());
  attempt(() => {
    const files = removeExpired({ keep: sessionId ? sessionDir(root, sessionId) : null });
    if (files) logRow(root, 'originals', { removed: 'expired', files }, { sessionId });
  });
}
// [SCOPE 093 / T020] END

// [SCOPE 093 / T027] BEGIN — an area's text is gone after a compaction, a clear or a new start: it may load again, engine on or off
function dropAreas(root, sessionId, source) {
  if (sessionId && source !== 'resume') attempt(() => forgetAreas(root, sessionId));
}
// [SCOPE 093 / T027] END

// [SCOPE 093 / T032] BEGIN — a clear after a restart request is that restart, carried out by the developer; the launcher takes its own
function carriedOut(root, sessionId, source) {
  if (source !== 'clear' || process.env.WXAI_REMOTE === '1') return;
  attempt(() => {
    const before = lastSession(root);
    if (before && before !== sessionId) takeRequest(root, before);
  });
}
// [SCOPE 093 / T032] END

// [SCOPE 093 / T012] BEGIN — session start entry
// MODIFIED-BY [SCOPE 093 / T027] — loaded areas are forgotten
// MODIFIED-BY [SCOPE 093 / T015] — state put back, old-snapshot-hook notice
// MODIFIED-BY [SCOPE 093 / T020] — retention of saved originals
// MODIFIED-BY [SCOPE 093 / T023] — the fallback's advice on command output
// MODIFIED-BY [SCOPE 093 / T031] — the session's status
// MODIFIED-BY [SCOPE 093 / T032] — a clean restart by hand counted
// MODIFIED-BY [SCOPE 093 / T040] — the state is put back when the check fails; a damaged state file is said once
await runHook('SessionStart', {
  whenOn({ input, root, sessionId }) {
    retention(root, sessionId);
    dropAreas(root, sessionId, input.source);
    const notices = [];
    let advice = null;
    attempt(() => {
      advice = check(root, sessionId, input.transcript_path, notices);
    });
    carriedOut(root, sessionId, input.source);
    if (sessionId) attempt(() => recordSession(root, sessionId));
    keepStatus(root, sessionId, { transcript: input.transcript_path });
    if (input.source !== 'compact' && oldSnapshotHook()) notices.push(OLD_SNAPSHOT_NOTICE);
    attempt(() => {
      const damaged = damagedNotice(root);
      if (damaged) notices.push(damaged);
    });
    let state = null;
    attempt(() => {
      state = restoredText(root);
    });
    const context = [state, advice].filter(Boolean).join('\n\n');
    if (!notices.length && !context) return undefined;
    return {
      ...(notices.length ? { systemMessage: notices.join('\n') } : {}),
      ...(context ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context } } : {}),
    };
  },
  whenOff({ input, root, sessionId, switches }) {
    retention(root, sessionId);
    dropAreas(root, sessionId, input.source);
    // The variable is set once, at launch: that is the change to log, not a later clear or compaction.
    if (switches.engineOffBy === 'environment' && ['startup', 'resume'].includes(input.source)) {
      try {
        logRow(root, 'switch', { setting: 'engine', scope: 'environment', value: 'off' }, { sessionId });
      } catch {
        /* the notice still goes out */
      }
    }
    return { systemMessage: OFF_NOTICE[switches.engineOffBy](cliCommand(root)) };
  },
});
// [SCOPE 093 / T012] END
