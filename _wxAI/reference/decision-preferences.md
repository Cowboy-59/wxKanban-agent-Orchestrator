# Decision preferences — reference (SPEC-164)

Read on demand when working on the Ask Gate preferences tier, the forks pass or the Change Impact
auto-continue. The always-on rules are in `_wxAI/rules/decision-preferences.md`.

## Files

| File | What | Written by |
|------|------|------------|
| `~/.wxai/preferences.yaml` | owner-approved rules (`P-nnnn`) | `prefs.mjs add / promote / revoke` only |
| `~/.wxai/pref-answers.jsonl` | answer history: kind, answer key, followed; no question text | the gate route (owner answers), `prefs.mjs record` |
| `decisions/settings.yaml` `preferences.mode` | off / observe / enforce (default off) | the owner |
| `decisions/gate-log.jsonl` | one line per answer, promote ask, revoke, hook continue | the gate, `prefs.mjs`, the impact hook |
| `_wxAI/askgate/preferences.example.yaml` | empty, commented example shipped in the kit | kit |

`WXAI_PREFS_HOME` points the home files at another folder (tests use a temp directory).

## Order of answers (Ask Gate)

1. Repo ledger (`decisions/ledger.yaml`, then the global tier) — answered with the decision id.
2. Preferences — only when the ledger did not answer, the gate and `preferences.mode` both enforce, and
   the classifier calls the question an assumption, or a blocker whose only reasons are
   approval/'unsure' (`OVERRIDABLE_REASONS`, `overridableBlocker`; FR-002 amendment DQ-02). Any other
   blocker reason wins: security, client-data, money, legal-compliance, irreversible, conflict,
   conversion-legacy-evidence, or a failed ledger search.
3. Default assumption — logged to `decisions/assumptions.yaml` as before.

## Matching (deterministic, `_wxAI/askgate/prefs.mjs`)

- `kindOf(question)`: first matching rule in `KIND_RULES` wins. Hard-stop kinds come first:
  `secrets`, `data-loss`, `destructive-ddl`, `push-deploy`. Then `approve-undo-only-rollback`,
  `test-text-only-edit`, `commit-local`, `go-with-recommendation`, `retry-step`, `file-location`,
  `naming`, `proceed-next-step`. No kind means no answer.
- A rule matches when its kind equals the question's kind and every comma-separated keyword of its
  `pattern` appears in the question. Revoked rules are ignored.
- `preferenceAnswer` returns an answer, or the reason it did not: `hard stop: <kind>`,
  `never-auto: P-x`, `ambiguous: P-x, P-y disagree`, `near miss: P-x`, `classifier blocker wins`
  (with `blockerRules`, the classifier rules that won). An answer that overrode an approval-only
  blocker carries `overrode: 'unsure'`.

## Gate-log fields

| Mode | Fields on the question's line |
|------|-------------------------------|
| off | none |
| observe | `kind`, `prefWouldAnswer: P-x` (or `prefMatched` / `prefBlocked` / `prefBlockerRules`) |
| enforce | `kind`, `prefId: P-x`, outcome `assumed:pref-nnnn` |

Either mode adds `prefOverrode: unsure` when the answer overrides an approval-only blocker; the line's
`class` stays `blocker`.

Separate lines: `pref-promote-ask`, `pref-revoke` (intercept `preferences`), and `hook-continue` /
`observed` with `wouldContinue: true` (intercept `impact-hook`).

## Promotion

`PROMOTE_AFTER = 3` answers that took the recommendation, none differing, never asked, no live rule
for the kind. Asked once (`promote-asked`); a no is remembered (`decline`); the rule is written only by
`promote --kind <slug> --approved-by <owner>`.

## Forks pass (`_wxAI/askgate/forks.mjs`)

`docs/GOD-Forks.json` holds `{ scope, source, forks: [{ question, recommendation, options? }] }`.
`list` renders one numbered list; `apply --reply "<owner reply>" --approved-by <owner>` writes one
Agreed, confirmed ledger entry per answered fork through `ledger.mjs`. Replies: `all recommended`,
`2: <answer>; rest recommended`, or a bare `yes`. Forks left open stay questions. The same answer
again is skipped; a different one supersedes the live entry.

## Change Impact auto-continue (`_wxAI/impact/lib/auto-continue.mjs`)

Two cases only, both gated by `preferences.mode`:

- **test-text-only**: an edit to a test file whose code is unchanged once string text and comments
  are blanked (a template literal with `${}` counts as code).
- **same-spec-rollback**: a `*rollback*.sql` under `specs/NNN-name/` whose every data-loss finding is
  a dropped table that a non-rollback `.sql` in the same spec folder creates.

Enforce continues with one `hook-continue` line; observe logs `observed` + `wouldContinue` and still
stops; off changes nothing. Every other Change Impact decision is unchanged.

## CLI

```
node _wxAI/askgate/prefs.mjs list [--json]
node _wxAI/askgate/prefs.mjs revoke <P-id> --approved-by <owner>
node _wxAI/askgate/prefs.mjs add --file <rule.json> --approved-by <owner>
node _wxAI/askgate/prefs.mjs candidates | check | kind "<question>"
node _wxAI/askgate/prefs.mjs promote-asked|decline|promote --kind <slug> [--approved-by <owner>]
node _wxAI/askgate/forks.mjs list --file <forks.json>
node _wxAI/askgate/forks.mjs apply --file <forks.json> --reply "<reply>" --approved-by <owner> [--dry-run]
```

`/wxLedger prefs list` and `/wxLedger prefs revoke <P-id>` wrap the first two.
