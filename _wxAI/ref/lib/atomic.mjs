// Project Reference atomic file write (SCOPE-162 / SPEC-162 T021).
//
// Every index file and the `.mcp.json` registration is written through a temp file and a
// rename, so a killed run never leaves half a file. Two runs can write at once (a query and a
// Cockpit save refresh), so each write takes its own temp name (pid + random): no run renames
// or deletes another run's temp file. On Windows a rename over a file that another process has
// open (an antivirus scan, an editor) fails with EPERM, EACCES or EBUSY for a moment, so the
// rename is retried a few times. When it still fails, the content is copied over the target
// instead, and the temp file is always removed. A temp file that vanished (ENOENT) is written
// once more.
//
// Plain .mjs, node built-ins only: the kit ships without node_modules.

import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

// [SCOPE 162 / T021] BEGIN — Atomic write: unique temp name, retried rename, copy fallback
/** Rename errors that are transient on Windows: another process holds the target open. */
const BUSY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** Rename retries before the copy fallback, and the first back-off in milliseconds (doubles). */
export const RENAME_RETRIES = 5;
export const RENAME_BACKOFF_MS = 10;

/** A temp name next to `file`, unique to this process and this write. */
export function tempNameFor(file) {
  return `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
}

function sleepSync(ms) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Write `text` to `file` atomically. `fs` overrides { writeFileSync, renameSync, copyFileSync,
 * rmSync, existsSync } and `sleep` the back-off; both are test seams.
 * Returns 'renamed' or 'copied' (the fallback after the rename kept failing).
 */
export function atomicWriteFile(file, text, { fs = {}, sleep = sleepSync, retries = RENAME_RETRIES, backoffMs = RENAME_BACKOFF_MS } = {}) {
  const write = fs.writeFileSync ?? writeFileSync;
  const rename = fs.renameSync ?? renameSync;
  const copy = fs.copyFileSync ?? copyFileSync;
  const remove = fs.rmSync ?? rmSync;
  const exists = fs.existsSync ?? existsSync;
  const tmp = tempNameFor(file);
  write(tmp, text, 'utf8');
  try {
    let wait = backoffMs;
    for (let attempt = 0; ; attempt++) {
      try {
        rename(tmp, file);
        return 'renamed';
      } catch (err) {
        const code = err?.code;
        if (code === 'ENOENT') {
          // The folder or the temp file went away under us: put both back once, then retry.
          if (attempt >= retries) throw err;
          mkdirSync(dirname(file), { recursive: true });
          if (!exists(tmp)) write(tmp, text, 'utf8');
        } else if (!BUSY_CODES.has(code)) {
          throw err;
        } else if (attempt >= retries) {
          // Still held open: copy over the target instead. Not atomic, but the content is whole.
          copy(tmp, file);
          return 'copied';
        }
        sleep(wait);
        wait *= 2;
      }
    }
  } finally {
    try {
      remove(tmp, { force: true });
    } catch {
      // best effort: a leftover temp file is ignored by every reader
    }
  }
}
// [SCOPE 162 / T021] END
