# Rule: decision preferences (SPEC-164)

**Trigger:** read this when a G.O.D. run, the Ask Gate or the Change Impact hook answers or offers to
answer a question from the owner's standing preferences, or when you are asked to list, add, promote
or revoke one. How the tier works: `_wxAI/reference/decision-preferences.md`.

## What a preference is

An owner's standing answer to a *kind* of question (naming, retry-step, commit-local, ...), kept in
`~/.wxai/preferences.yaml` and shared by every project on the machine. The Ask Gate reads it after
the repo ledger and before the default assumption. It is off unless `decisions/settings.yaml` turns it
on:

```yaml
preferences:
  mode: off       # default: never read
  # observe: log what a preference would have answered, answer nothing
  # enforce: a matching preference answers the question
```

## Always

- The repo ledger wins. A preference answers only what the ledger did not.
- A preference answers an **assumption-class** question, or a blocker whose **only** reasons are
  approval/'unsure' (asks for approval, too short to judge). Every other blocker reason always reaches
  the owner: security (secrets included), client-data, money, legal-compliance, irreversible (data
  loss, DDL, push/deploy), conflict, conversion-legacy-evidence, a failed ledger search (FR-002,
  amended by DQ-02). An override is logged with `prefOverrode: unsure`.
- Hard stops always reach the owner, whatever the mode or the rules: **secrets, data loss,
  destructive DDL, push or deploy**. So does a rule marked `neverAuto`, two rules that disagree
  (ambiguous), and a rule whose keywords are only partly present (near miss).
- Each answer, promote ask, revoke and Change Impact auto-continue is one line in
  `decisions/gate-log.jsonl` with time, session, kind and preference id. An answer's outcome reads
  `assumed:pref-NNNN`.
- After 3 identical answers that took the recommendation, ask the owner **once** whether to make it a
  preference (`prefs.mjs candidates`, then `promote-asked`). Record a no with `decline`; never offer
  that kind again. Write the rule only on a yes (`promote --approved-by <owner>`).
- In a `--create` run, list the foreseeable forks once (`forks.mjs list`) and apply the owner's one
  reply verbatim (`forks.mjs apply --reply "..." --approved-by <owner>`). Never list a hard stop as a
  fork.

## Never

- Never write `~/.wxai/preferences.yaml` or `~/.wxai/pref-answers.jsonl` yourself, by any tool. The
  ledger-guard hook denies it. They change only through `node _wxAI/askgate/prefs.mjs`
  (`add`, `promote`, `revoke`) with `--approved-by` naming the owner, on the owner's own answer.
- Never pass your own name, `kain`, or another agent as `--approved-by`, and never run those commands
  under `WXAI_WORKER=1`; both are refused.
- Never add a rule for a hard-stop kind, and never put a project name, path or customer detail in a
  rule; `add` refuses both.
- Never switch `preferences.mode` on the owner's behalf. The setting is the owner's.
- Never ship the owner's rules in the kit. The kit carries `_wxAI/askgate/preferences.example.yaml`,
  which holds none.
