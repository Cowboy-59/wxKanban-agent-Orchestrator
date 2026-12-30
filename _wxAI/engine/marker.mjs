// Context Engine: the wording the model sees in place of what was cut (SCOPE-093 FR-017, FR-018, FR-026).
//
// The only place with this wording. The steer is what makes a restore cheap: the spike measured 69%
// fewer tokens with it than with a plain "too big" marker, so a change here needs the regression
// suite (cases needle-restore and marker-steer).

// [SCOPE 093 / T021] BEGIN — how to look something up without paging through the file
export const STEER = 'If you are looking for something, use Grep on that file first, then Read only the lines around the match with offset and limit. Do not page through the whole file in ranges.';
// [SCOPE 093 / T021] END

// [SCOPE 093 / T022] BEGIN — the one refusal of a ranged read past the budget
// MODIFIED-BY [SCOPE 093 / T042] — its own wording: search only when there is something to search for, otherwise ask again
export function budgetRefusal(count) {
  return `Context engine: this file was already read in ranges ${count} times in this session. If you know what you are looking for, use Grep on that file first, then Read only the lines around the match with offset and limit. If there is nothing you can search for, send the same request again: it will go through.`;
}
// [SCOPE 093 / T022] END

// [SCOPE 093 / T023] BEGIN — the fallback's two texts: a refused whole-file read, and where long command output goes
export function wholeReadRefusal(limit) {
  return `Context engine: this file is over ${limit} characters and is not read whole. ${STEER}`;
}

export function commandAdvice(path, limit) {
  return `Context engine: long tool results cannot be shortened in this Claude Code version. When a command may print more than ${limit} characters, send its output to this file: command > "${path}" 2>&1 . The next command replaces it, so run such commands one at a time. ${STEER}`;
}
// [SCOPE 093 / T023] END

// [SCOPE 093 / T021] BEGIN — the one marker line: how many lines are missing, which, and where the original is
// MODIFIED-BY [SCOPE 093 / T048] — a read Claude Code itself cut: the saved original lacks the later lines, so the search goes to the file that was read
/** `held`: how many lines the saved original of a read holds; `file`: the file that was read. */
export function markerLine({ total, hidden, from, to, notes = [], path, held = total, file }) {
  const partial = held < total;
  const facts = partial && !file ? [...notes, `the saved original holds lines 1 to ${held}`] : notes;
  const missing = hidden ? `${hidden} of ${total} lines are not shown here (lines ${from} to ${to}${facts.length ? `; ${facts.join('; ')}` : ''}).` : `Not everything is shown here (${facts.join('; ')}).`;
  const where = partial && file
    ? `Claude Code itself returned only lines 1 to ${held} of this file, and exactly those are saved at ${path} . If you are looking for something, use Grep on ${file} first: a search covers all ${total} lines of it. Then Read only the lines around the match with offset and limit. Do not page through the file in ranges.`
    : `The exact original is saved at ${path} . ${STEER}`;
  return `[Trimmed by the context engine. ${missing} ${where}]`.replace(/[\r\n]+/g, ' ');
}
// [SCOPE 093 / T021] END
