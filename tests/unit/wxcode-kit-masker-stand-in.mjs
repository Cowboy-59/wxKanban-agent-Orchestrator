/**
 * [SPEC 176 / T020] A made-up secret masker for the wxCode Kit tests' small source trees.
 *
 * The `masker` gate runs on every build, so a stand-in tree whose build must pass needs a masker, the
 * source it says it was built from, and the two session scripts the gate runs it through (T021).
 * No text here is the real one, and none holds a token.
 */
import crypto from 'node:crypto';

export const MASKER = '_wxAI/remote/redact.cjs';
export const MASKER_SOURCE = 'wxkanban-agent/apps/remote-bridge/src/redact.ts';
export const SOURCE_TEXT = '// stand-in source\n';
export const INBOX = '_wxAI/remote/session-inbox-lib.mjs';
export const FEED = '_wxAI/remote/session-feed-worker.mjs';
export const SESSION_SCRIPTS = [INBOX, FEED];

// [SCOPE 176 / T020] BEGIN — a masker that passes the gate for the given source text
export function maskerText(source = SOURCE_TEXT) {
  const sha = crypto.createHash('sha256').update(source, 'utf8').digest('hex');
  return `// source-sha256: ${sha}\nexports.redactSecrets = (text) => ({ text: text.replace(/yca_\\w+/g, '[redacted]') });\n`;
}
// [SCOPE 176 / T020] END

// [SCOPE 176 / T021] BEGIN — a room reply script whose mask step loads the masker from the given folders of the root
export function inboxText(folders = [['_wxAI', 'remote']]) {
  return [
    "import { createRequire } from 'node:module';",
    "import { existsSync } from 'node:fs';",
    "import { join } from 'node:path';",
    'const require = createRequire(import.meta.url);',
    `const FOLDERS = ${JSON.stringify(folders)};`,
    'export function mask(root, text) {',
    "  const path = FOLDERS.map((folder) => join(root, ...folder, 'redact.cjs')).find((candidate) => existsSync(candidate));",
    '  if (!path) return null;',
    '  try { return require(path).redactSecrets(text).text; } catch { return null; }',
    '}',
    '',
  ].join('\n');
}
// [SCOPE 176 / T021] END

// [SCOPE 176 / T021] BEGIN — a session feed script that masks the transcript's text with the masker from the given folders
export function feedText(folders = [['_wxAI', 'remote']]) {
  return [
    "import { createRequire } from 'node:module';",
    "import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    'const require = createRequire(import.meta.url);',
    `const FOLDERS = ${JSON.stringify(folders)};`,
    "const p = JSON.parse(Buffer.from(process.argv[2], 'base64').toString('utf8'));",
    "const text = JSON.parse(readFileSync(p.transcriptPath, 'utf8').trim().split('\\n').pop()).message.content[0].text;",
    "const path = FOLDERS.map((folder) => join(p.root, ...folder, 'redact.cjs')).find((candidate) => existsSync(candidate));",
    'if (path) {',
    "  mkdirSync(join(p.root, '.wxai'), { recursive: true });",
    "  writeFileSync(join(p.root, '.wxai', 'session-feed.jsonl'), `${JSON.stringify({ text: require(path).redactSecrets(text).text })}\\n`);",
    '}',
    '',
  ].join('\n');
}
// [SCOPE 176 / T021] END

// [SCOPE 176 / T020] BEGIN — puts the files into a test's tree with that test's own `put(rel, text)`
// [SCOPE 176 / T021] MODIFIED-BY — the two session scripts too
export function putMasker(put) {
  put(MASKER_SOURCE, SOURCE_TEXT);
  put(MASKER, maskerText());
  put(INBOX, inboxText());
  put(FEED, feedText());
}
// [SCOPE 176 / T020] END
