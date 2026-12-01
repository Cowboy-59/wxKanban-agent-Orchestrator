---
description: ref — the Project Reference. Look up code symbols, specs, tasks, scopes, docs, rules and approved decisions in this project's local index before grepping; cited answers with path:line. Also --rebuild, --health and --drift (task status against fenced code, specs after the fence baseline; --all for every spec).
args: "{{args}}"
ai-compat: universal
claude-code: true
cursor: true
blackboxai: true
model: haiku
---

# ref — the Project Reference

One local index in `.wxai/ref-index/` covers this project's code symbols and its text: scopes,
specs, plans, tasks, brainstorms, the decision ledger, rules and docs. Ask it before you grep or
read files to find something. The index refreshes itself on every query and on every save in the
Dev Cockpit, so there is nothing to start or keep running.

Run the command with the arguments given, from the project root, and show its output as it is:

```bash
wxkanban-agent ref {{args}}
```

If `wxkanban-agent` is not on the path, the same command runs with plain node:

```bash
node _wxAI/ref/ref.mjs {{args}}
```

## Arguments

- `<query>` (optional): a symbol name, a phrase, a decision or a question. Prints cited hits, each with a snippet and a Confirmed or Likely label.
- `--json` — print the answer as JSON (same hits).
- `--rebuild` — index everything from empty, embed what the vector cache lacks, and report the counts.
- `--health` — index counts, build and refresh times, and the vector state. Reads only.
- `--drift` — per spec, tasks marked todo that already have fenced code and tasks marked done with no fenced code; one line per mismatch. Checks only specs created on or after the 2026-05-13 fence baseline; the last line names that set and how many older specs were left out. Reads only.
- `--drift --all` — the same report over every spec, older ones included. Reads only.
- `--refresh <file...>` — re-index just these files. The Cockpit runs it on save.

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | match |
| 3 | ambiguous: narrow the query |
| 4 | no match |
| 2 | usage error: nothing ran |

On exit 3, ask a narrower query. On exit 4, say there is no match and fall back to a normal search.
Cite the hits by the path:line, ledger ID or brainstorm row they give; do not restate them as fact
without the citation. The same tool is available to Claude Code as the `ref` tool of the
`wxkanban-ref` MCP server.
