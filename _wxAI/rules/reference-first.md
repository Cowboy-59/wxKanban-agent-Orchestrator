# Reference First Rule

**Rule ID**: reference-first
**Applies To**: every AI agent working in a project that has the Project Reference index (SCOPE-162 / SPEC-162 FR-013)
**Enforcement**: Rule plus a nudge hook (SPEC-162 FR-021, Amendment D): in a session that has not run `ref`, the first Grep, Glob or Bash grep/rg/find is refused once with a pointer to `ref`; sending it again goes through. The one-line summary is in `CLAUDE.md` → *AI Behavior*; this file holds the detail.

---

## Rule Statement

**To find code, a decision or a document, query the Project Reference index (`ref`) first. Use Grep or Glob only to find an exact string, or after `ref` exits 3 (ambiguous) or 4 (no match).**

---

## Why This Rule Exists

- A Grep/Glob/Read hunt spends many tool calls and tokens before it finds the right line.
- `ref` returns a cited answer in one call: a path:line, a ledger ID or a brainstorm row, with a short snippet.
- The index covers code symbols, specs, plans, tasks, scopes, docs, rules and the decision ledger, so one query covers all of them.
- The benchmark (`scripts/ref-bench.mjs`, SPEC-162 T017) measures the saving: the same questions are run with the index off and on.

---

## How To Query

Use the first one that is available:

1. The MCP tool `ref` (server `wxkanban-ref`), with `{ "query": "<question or symbol>" }`.
2. The CLI: `wxkanban-agent ref "<query>"`.
3. Plain Node, with no node_modules: `node _wxAI/ref/ref.mjs "<query>"`.

All three call the same library and return the same hits. Add `--json` to the CLI for machine-readable output.

A good query is a symbol name, a phrase from the code or doc, or the question itself ("where is the Ask Gate match threshold set").

---

## Reading The Answer

| Exit | Meaning | What to do |
|------|---------|-----------|
| 0 | Match | Read only the cited line range. Do not open the whole file or search again. |
| 3 | Ambiguous | Narrow the query once (add a file area, a symbol or a scope number). If it is still ambiguous, Grep is allowed. |
| 4 | No match | Grep or Glob is allowed. |
| 2 | Usage error | Fix the command. |

- Each hit is labelled **Confirmed** or **Likely**. Check a Likely hit by reading the cited range before relying on it.
- A decision answer cites a ledger ID (`D-NNNN`). The ledger stays the only source of decisions. Quote the cited entry and do not paraphrase it into a new decision.

---

## When Grep Or Glob Is Still Right

- The target is an exact string: an error message, a literal, an env var name, a config key, a fence label.
- `ref` exited 3 after one narrowing, or exited 4.
- The project has no index yet. `ref --health` reports this. Do not run `ref --rebuild` on your own; the owner or the kit install builds the index.
- The work needs every occurrence, such as a rename, a retirement sweep or a usage count. `ref` returns top hits, not all hits.

---

## What This Rule Does Not Do

- It never blocks a search for good. The hook (`_wxAI/ref/hook-ref-first.mjs`) refuses only the first search of a session that has not run `ref`; the same search sent again goes through, and nothing is refused after a `ref` call. A grep after a pipe (a filter) is never refused. `WXKANBAN_REF_FIRST=off` turns it off; with no index it does nothing.
- It does not replace `search-before-suggest.md`. That rule says *when* to search before suggesting; this rule says *how* to search.
- It does not change the Ask Gate. The Ask Gate already uses the reference index for decision lookups (SPEC-162 T016).
