// Context Engine: replace an oversized Read, Bash or Grep result with a shortened one (SCOPE-093 FR-017).
//
// Passes whole (null): a result within the limit, a line range the model asked for, a result Claude
// Code already saved to a file, a Grep result that Claude Code saves and shows as a preview after the
// hooks (GREP_SAVED_OVER), a read of a saved original, and any result that is not the tool's own
// successful shape (a refusal, a permission message, error text, an image, a notebook). What a command
// writes to its error stream is error text and stays whole beside the shortened output.
//
// The original is saved before the result is replaced; when it cannot be saved, nothing is replaced.

import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, resolve } from 'node:path';
import { cutCommand, cutRead, cutSearch } from './cut-rules.mjs';
import { markerLine } from './marker.mjs';
import { isSavedOriginal, originalFile, saveOriginal } from './originals.mjs';

// [SCOPE 093 / T021] BEGIN — the output kinds; the kind is the first part of an original's file name
export const KINDS = { Read: 'read', Bash: 'bash', Grep: 'grep' };
const isText = (v) => typeof v === 'string';
// [SCOPE 093 / T021] END

// [SCOPE 093 / T040] BEGIN — what can be a path in a shell command: its words, quotes taken off, and the pieces between quotes, brackets and signs
function pathsIn(command, env) {
  const words = command.match(/(?:"[^"]*"|'[^']*'|\\.|[^\s"'|;&<>()`])+/g) ?? [];
  const found = new Set([...words.map((w) => w.replace(/["']/g, '').replace(/\\ /g, ' ')), ...command.split(/[\s"'`|;&<>()=,]+/)]);
  const home = env.HOME || homedir();
  return [...found].filter((p) => /[\\/]/.test(p)).map((p) => {
    const path = p.replace(/^(?:~|\$HOME|\$\{HOME\})(?=[\\/])/, () => home);
    // Git Bash writes C:\ as /c/.
    return process.platform === 'win32' ? path.replace(/^\/([a-z])\//i, '$1:/') : path;
  });
}
// [SCOPE 093 / T040] END

// [SCOPE 093 / T021] BEGIN — does this call read a saved original? Gives the original's kind, 'unknown', or null
// MODIFIED-BY [SCOPE 093 / T040] — a command counts by the paths in it, not by the name of the engine folder
export function restoredKind({ tool, toolInput = {}, cwd, env = process.env }) {
  if (tool === 'Bash') {
    const command = String(toolInput.command ?? '');
    if (![cwd, ...pathsIn(command, env)].some((p) => isSavedOriginal(p, { cwd, env }))) return null;
    return /[\\/](read|bash|grep)-[^\\/\s'"]+\.txt/.exec(command)?.[1] ?? 'unknown';
  }
  const path = (tool === 'Read' ? toolInput.file_path : toolInput.path) ?? cwd;
  if (!isText(path) || !isSavedOriginal(path, { cwd, env })) return null;
  return /^(read|bash|grep)-/.exec(basename(path))?.[1] ?? 'unknown';
}
// [SCOPE 093 / T021] END

// [SCOPE 093 / T021] BEGIN — whole-file read
function readParts({ toolInput, response, limit }) {
  const file = response.file;
  if (response.type !== 'text' || !isText(file?.content) || file.content.length <= limit) return null;
  if (toolInput.offset != null || toolInput.limit != null || toolInput.pages != null) return null;
  const cut = cutRead(file.content.split('\n'), { limit, total: file.totalLines });
  return { original: file.content, cut, build: (content) => ({ ...response, file: { ...file, content, numLines: content.split('\n').length } }) };
}
// [SCOPE 093 / T021] END

// [SCOPE 093 / T021] BEGIN — command output
function commandParts({ toolInput, response, limit }) {
  const text = response.stdout;
  if (!isText(text) || text.length <= limit || response.isImage || response.persistedOutputPath || response.backgroundTaskId) return null;
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return { original: text, cut: cutCommand(lines, { limit, command: String(toolInput.command ?? '') }), build: (stdout) => ({ ...response, stdout }) };
}
// [SCOPE 093 / T021] END

// [SCOPE 093 / T021] BEGIN — which file a search line belongs to
function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** A search in one file gives lines without its name. A context line (`file-12-text`) is no match: null. */
function fileOfMatch({ toolInput, cwd }) {
  const only = isText(toolInput.path) && isFile(resolve(cwd, toolInput.path)) ? toolInput.path : null;
  const numbered = toolInput['-n'] !== false;
  if (only) return (line) => (!numbered || /^\d+:/.test(line) || line.startsWith(only) ? only : null);
  return (line) => (numbered ? /^(.+?):\d+:/ : /^((?:[A-Za-z]:)?[^:]+):/).exec(line)?.[1] ?? null;
}
// [SCOPE 093 / T021] END

// [SCOPE 093 / T041] BEGIN — above this many characters Claude Code saves a Grep result itself and shows a preview of about 2,260
// Measured on 2026-12-28 with Claude Code 2.1.358 and no engine: 20,000 characters arrived whole, 20,001
// as a preview; a list of files likewise. A hook sees no sign of it (persistedOutputPath is not set), and
// the engine's cut (about 5,500) would take the preview's place. With the default limit, also 20,000, the
// engine therefore cuts no Grep result; it does when `trimLimit` is set lower.
const GREP_SAVED_OVER = 20_000;
const leftAlone = (text, limit) => text.length <= limit || text.length > GREP_SAVED_OVER;
// [SCOPE 093 / T041] END

// [SCOPE 093 / T021] BEGIN — search results, in each of the three output modes
// MODIFIED-BY [SCOPE 093 / T041] — a result Claude Code saves and previews itself passes whole
function searchParts({ toolInput, response, limit, cwd }) {
  if (response.persistedOutputPath) return null;
  if (response.mode === 'files_with_matches') {
    if (!Array.isArray(response.filenames) || !response.filenames.every(isText)) return null;
    const original = response.filenames.join('\n');
    if (leftAlone(original, limit)) return null;
    const cut = cutSearch(response.filenames, { limit, fileOf: () => null });
    return { original, cut, build: (text) => ({ ...response, filenames: text.split('\n'), numFiles: text.split('\n').length }) };
  }
  const text = response.content;
  if (!['content', 'count'].includes(response.mode) || !isText(text) || leftAlone(text, limit)) return null;
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (response.mode === 'content') {
    const cut = cutSearch(lines, { limit, fileOf: fileOfMatch({ toolInput, cwd }) });
    return { original: text, cut, build: (content) => ({ ...response, content, numLines: content.split('\n').length }) };
  }
  const countOf = (line) => Number(/:(\d+)$/.exec(line)?.[1] ?? 0);
  const cut = cutSearch(lines, { limit, fileOf: (line) => /^(.+):\d+$/.exec(line)?.[1] ?? null, countOf });
  const shown = lines.slice(0, cut.before.length);
  return { original: text, cut, build: (content) => ({ ...response, content, numFiles: shown.length, numMatches: shown.reduce((n, l) => n + countOf(l), 0) }) };
}
// [SCOPE 093 / T021] END

// [SCOPE 093 / T021] BEGIN — trim one result: { output, before, after } in characters, or null when it passes whole
// MODIFIED-BY [SCOPE 093 / T031] — also gives the path of the original
// MODIFIED-BY [SCOPE 093 / T048] — the marker gets the path of the file that was read
const PARTS = { Read: readParts, Bash: commandParts, Grep: searchParts };

export function trimResult(root, { tool, toolInput = {}, response, toolUseId, sessionId, transcript, cwd = root, limit }, env = process.env) {
  if (!Object.hasOwn(PARTS, tool) || !response || typeof response !== 'object' || response.is_error || response.error) return null;
  if (!sessionId || !toolUseId || restoredKind({ tool, toolInput, cwd, env })) return null;
  const parts = PARTS[tool]({ toolInput, response, limit, cwd });
  if (!parts) return null;
  const id = `${KINDS[tool]}-${toolUseId}`;
  const text = [...parts.cut.before, markerLine({ ...parts.cut, file: toolInput.file_path, path: originalFile(root, sessionId, id, env) }), ...parts.cut.after].join('\n');
  if (text.length >= parts.original.length) return null;
  const path = saveOriginal(root, { sessionId, toolUseId: id, text: parts.original, transcript }, env);
  return { output: parts.build(text), before: parts.original.length, after: text.length, path };
}
// [SCOPE 093 / T021] END
