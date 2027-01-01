/**
 * [SPEC 176 / T020] A made-up secret masker for the wxCode Kit tests' small source trees.
 *
 * The `masker` gate runs on every build, so a stand-in tree whose build must pass needs a masker and the
 * source it says it was built from. Neither text is the real one, and neither holds a token.
 */
import crypto from 'node:crypto';

export const MASKER = '_wxAI/remote/redact.cjs';
export const MASKER_SOURCE = 'wxkanban-agent/apps/remote-bridge/src/redact.ts';
export const SOURCE_TEXT = '// stand-in source\n';

// [SCOPE 176 / T020] BEGIN — a masker that passes the gate for the given source text
export function maskerText(source = SOURCE_TEXT) {
  const sha = crypto.createHash('sha256').update(source, 'utf8').digest('hex');
  return `// source-sha256: ${sha}\nexports.redactSecrets = (text) => ({ text: text.replace(/yca_\\w+/g, '[redacted]') });\n`;
}
// [SCOPE 176 / T020] END

// [SCOPE 176 / T020] BEGIN — puts both files into a test's tree with that test's own `put(rel, text)`
export function putMasker(put) {
  put(MASKER_SOURCE, SOURCE_TEXT);
  put(MASKER, maskerText());
}
// [SCOPE 176 / T020] END
