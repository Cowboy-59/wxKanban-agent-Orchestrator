// Project Reference: fence links on code entries (SCOPE-162 / SPEC-162 FR-004).
//
// Every code entry carries the `[SCOPE NNN / Tnnn]` label of each fence that encloses its line,
// read from the existing fence data (`fencesIn`, the same reader the Cockpit CodeLens and
// auditfences use). An entry no fence encloses carries no label and prints as "unfenced".
//
// Plain .mjs, node built-ins only: the kit ships without node_modules.

import { fencesIn } from '../../impact/fence-usage.mjs';
import { UNFENCED } from './store.mjs';

// [SCOPE 162 / T006] BEGIN — Fence labels: enclosing [SCOPE NNN / Tnnn] per line, or unfenced
/** The printed label of one fence. */
export const fenceLabel = (f) => `[SCOPE ${f.scope} / ${f.task}]`;

/**
 * `(line) => labels` for one source text: the label of every fence whose BEGIN..END encloses
 * the line, outermost first. An unclosed fence encloses nothing.
 */
export function fenceLookup(src) {
  const fences = fencesIn(String(src ?? ''));
  if (!fences.length) return () => [];
  return (line) =>
    fences
      .filter((f) => f.line <= line && f.endLine >= line)
      .sort((a, b) => a.line - b.line || b.endLine - a.endLine)
      .map(fenceLabel);
}

/** The `fencesAt(path, src)` the symbol builders take. The path is not needed: fences live in the text. */
export const fencesAtFor = (_path, src) => fenceLookup(src);

/** How an entry's fences print: its labels, or "unfenced" when it has none. */
export const fenceText = (entry) => (entry?.fences?.length ? entry.fences.join(' ') : UNFENCED);
// [SCOPE 162 / T006] END
