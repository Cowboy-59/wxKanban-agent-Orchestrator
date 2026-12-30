// Context Engine: what happens when a tool result can no longer be replaced (SCOPE-093 FR-026).
//
// In use only while the session-start probe has turned the trim off (trimOffBy 'probe'):
//   - a whole-file read over the limit is refused, with the steer wording;
//   - Claude is told to send long command output to one owner-only file and to search that.
// The command itself is never rewritten: Claude Code would then judge its permission on text the
// developer's allow and deny rules were not written for. Claude Code's own rule, which puts very
// large command output in a file, still applies when the advice is not followed.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { commandAdvice, wholeReadRefusal } from './marker.mjs';
import { noteRepo, noteTranscript, originalFile } from './originals.mjs';
import { writePrivate } from './paths.mjs';

// [SCOPE 093 / T023] BEGIN — files whose size says nothing about the text a read gives
const NOT_PLAIN_TEXT = /\.(png|jpe?g|gif|webp|pdf|ipynb)$/i;
const COMMAND_FILE = 'command-output';
// [SCOPE 093 / T023] END

// [SCOPE 093 / T023] BEGIN — the fallback in one phrase, for the notice; only what does work is named
export function fallbackPhrase(failed, limit) {
  const parts = [];
  if (!failed.includes('refuse')) parts.push(`whole-file reads over ${limit} characters are refused`);
  if (!failed.includes('start')) parts.push('Claude is told to send long command output to a file');
  return parts.join(', ') || null;
}
// [SCOPE 093 / T023] END

// [SCOPE 093 / T023] BEGIN — is this a whole-file read over the limit? Gives the refusal text, or null
export function refuseWholeRead({ toolInput, cwd, limit }) {
  const { file_path: path, offset, limit: rows, pages } = toolInput;
  if (typeof path !== 'string' || offset != null || rows != null || pages != null || NOT_PLAIN_TEXT.test(path)) return null;
  const file = resolve(cwd, path);
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size <= limit) return null;
  // A character takes at most 3 bytes per unit counted: above that the file need not be read.
  if (stat.size <= limit * 3 && readFileSync(file, 'utf8').length <= limit) return null;
  return wholeReadRefusal(limit);
}
// [SCOPE 093 / T023] END

// [SCOPE 093 / T023] BEGIN — make the command output file (kept and wiped with the session's originals) and say how to use it
export function commandFallback(root, { sessionId, transcript, limit }, env = process.env) {
  const file = originalFile(root, sessionId, COMMAND_FILE, env);
  noteRepo(root, env);
  noteTranscript(root, sessionId, transcript, env);
  // Made here so that it is owner-only: a shell that writes to an existing file keeps its mode.
  if (!existsSync(file)) writePrivate(file, '', env);
  return commandAdvice(file, limit);
}
// [SCOPE 093 / T023] END
