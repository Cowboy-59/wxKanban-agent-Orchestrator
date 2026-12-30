// Context Engine: does a text hold a secret or an e-mail address? (SCOPE-093 FR-016, FR-021)
//
// The kit's secret patterns, the same as MASK_RULES and EMAIL_RULE in _wxAI/ref/lib/scrub.mjs. They
// are repeated here because the engine also runs from the global profile, where that file is not
// installed. tests/unit/engine/state.test.ts fails when the two lists differ.

// [SCOPE 093 / T015] BEGIN — the kit's secret patterns, and the check
export const SECRET_PATTERNS = [
  ['private-key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/],
  ['connection-string', /\b[a-z][a-z0-9+.-]{1,20}:\x2f\x2f[^\s:@\x2f]*:[^\s@\x2f]+@[^\s\x27\x22\x60<>)]+/i],
  ['bearer', /\bBearer\s+[A-Za-z0-9._~+\x2f=-]{8,}/],
  ['assignment', /\b([A-Za-z0-9_-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)[A-Za-z0-9_-]*)(\s*[:=]\s*)(\x22[^\x22\n]*\x22|\x27[^\x27\n]*\x27|[^\s,;]+)/i],
  ['yca-token', /\byca_[A-Za-z0-9_-]{6,}/],
  ['prefixed-key', /\b(?:sk-[A-Za-z0-9_-]{16,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/],
  ['opaque-token', /\b(?=[A-Za-z0-9_-]{32,}\b)(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{32,}\b/],
  ['email', /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/],
];

/** The name of the first pattern the text matches, or null. */
export function secretIn(text) {
  return SECRET_PATTERNS.find(([, re]) => re.test(text))?.[0] ?? null;
}
// [SCOPE 093 / T015] END
