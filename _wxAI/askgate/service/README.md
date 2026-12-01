# Ask Gate search status

The Ask Gate's semantic backend is the **Project Reference index** (`_wxAI/ref`, SPEC-162
FR-014). The separate OpenViking service it used before is retired (SCOPE-142 Amendment C): there
is nothing to install, start or keep running.

Plainly:

- The gate searches the Decision Ledger through the reference index first (`../ref-backend.mjs`).
  The ledger is read fresh on every question, so a decision recorded a second ago is found.
- When the project has vectors, a near match by meaning shows as **context**. It never answers
  on its own. Answers come from the keyword score and the match threshold (default 0.5,
  `decisions/settings.yaml` `gate.matchThreshold`).
- Without vectors the answer is **keyword-only**, and the health line says so.
- When the reference library is missing, or does not answer inside the budget, the gate uses
  **file search** over the same ledger, and the health line says so.
- The ledger stays the only source of answers. Every hit is re-checked against the real ledger.

Script (nothing here runs by itself):

| Script | What it does |
|---|---|
| `status.mjs` | Prints which search the gate uses (reference index, hybrid or keyword-only, or file search), the number of ledger entries indexed and the vectors cached. Reads files only. Exit 0 when the reference index is usable, 1 on file search. `--json` for the raw values. |

The threshold was re-tuned for the reference index. The run and its numbers are recorded in
`specs/162-project-reference/askgate-threshold-tuning.md`.
