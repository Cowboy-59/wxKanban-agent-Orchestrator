// Context Engine: what stays of an oversized result, per kind of output (SCOPE-093 FR-017).
//
// Each rule takes the lines and gives { before, after, ...facts for the marker }: the lines shown
// before the marker and after it. How much stays is a share of the size limit, so it follows the setting.
//
//   read     the first part
//   command  the head, a larger tail, and lines from the middle that look like errors, with line numbers
//   test run the same, plus the summary and every failing test in full
//   search   the first matches, and per file how many of the rest

// [SCOPE 093 / T021] BEGIN — shares of the size limit, and the longest line shown whole
const SHARE = { read: 0.4, head: 0.1, tail: 0.2, errors: 0.1, search: 0.25 };
const MAX_LINE = 1_000;
const MAX_FILES_LISTED = 50;
// [SCOPE 093 / T021] END

// [SCOPE 093 / T021] BEGIN — cut one long line, and take lines from one end up to a number of characters
function cutLine(line, max) {
  return line.length > max ? line.slice(0, max).replace(/[\ud800-\udbff]$/, '') : line;
}

function take(lines, budget, { fromEnd = false } = {}) {
  const max = Math.min(MAX_LINE, Math.max(1, Math.floor(budget)));
  const taken = [];
  let cut = 0;
  for (let used = 0; taken.length < lines.length; ) {
    const line = fromEnd ? lines[lines.length - 1 - taken.length] : lines[taken.length];
    const shown = cutLine(line, max);
    used += shown.length + 1;
    if (taken.length && used > budget) break;
    if (shown !== line) cut++;
    taken.push(shown);
  }
  return { lines: fromEnd ? taken.reverse() : taken, cut };
}

const cutNote = (cut) => (cut ? [`${cut} long line(s) cut at ${MAX_LINE} characters or less`] : []);
// [SCOPE 093 / T021] END

// [SCOPE 093 / T021] BEGIN — whole-file read: the first part. `total` can be more than Claude Code itself returned
// MODIFIED-BY [SCOPE 093 / T048] — `held`: how many lines the saved original holds; the marker has the wording
export function cutRead(lines, { limit, total }) {
  const first = take(lines, limit * SHARE.read);
  const all = Math.max(total ?? 0, lines.length);
  return { before: first.lines, after: [], total: all, hidden: all - first.lines.length, from: first.lines.length + 1, to: all, held: lines.length, notes: cutNote(first.cut) };
}
// [SCOPE 093 / T021] END

// [SCOPE 093 / T021] BEGIN — signs of an error, of a test run, and of where a failing test starts and ends
const COLOR = /\u001b\[[0-9;]*[A-Za-z]/g;
const plain = (line) => line.replace(COLOR, '').replace(/\r$/, '');
const looksLikeError = (line) => /error|fail|exception|fatal|denied|refused|traceback|panic/i.test(line.replace(/\b(?:0|no) (?:errors?|failed|failures?|failing)\b/gi, ''));

const TEST_COMMAND = /\b(?:vitest|jest|mocha|pytest|unittest|playwright test|phpunit|rspec|ctest|node --test|(?:npm|pnpm|yarn|bun)(?: run)? test\S*|(?:go|cargo|dotnet|deno|mvn|gradle|gradlew|make) test)\b/;
const SUMMARY = new RegExp(
  [
    '^\\s*(?:Test Files|Tests|Test Suites|Snapshots|Duration|Time):?\\s+\\S',
    '^=+ .*(?:summary|passed|failed|error).*=+$',
    '^test result:',
    '^\\s*\\d+ (?:passing|failing|passed|failed|skipped|flaky)\\b',
    '^(?:#|\u2139) (?:tests|pass|fail)\\b',
    '^Tests run:',
    '^FAILURES!$',
    '^\\d+ examples?,',
    '^Ran \\d+ tests?\\b',
    '^(?:Passed|Failed)!\\s+-',
    '^(?:ok|FAIL)\\s+\\S+\\s+[\\d.]+s$',
  ].join('|'),
);
const FAILING = /^\s*(?:FAIL(?:ED)?\b|[\u00d7\u2717\u2715\u2716]\s|\u25cf (?!Console)|not ok\b|--- FAIL:|\d+\) \S|ERROR: |Failed \S)|^_{3,} .+ _{3,}$|^---- .+ stdout ----$|\.\.\. FAILED$|\bFAILED\s+\[\s*\d+%\]$/;
const PASSING = /^\s*(?:[\u2713\u221a\u2714]\s|PASS(?:ED)?\b|ok \d|--- PASS:|Passed \S|=== RUN)|\.\.\. ok$|\bPASSED\s+\[\s*\d+%\]$/;
// [SCOPE 093 / T021] END

// [SCOPE 093 / T021] BEGIN — is this the output of a test run: by its command, or by a summary near its end
export function isTestRun(command, lines) {
  return TEST_COMMAND.test(command) || lines.slice(-30).some((l) => SUMMARY.test(plain(l)));
}
// [SCOPE 093 / T021] END

// [SCOPE 093 / T021] BEGIN — indexes of the summary and of every failing test, from its first line to the next test or the summary
export function testLines(lines) {
  const keep = new Set();
  const runs = new Map();
  let failing = false;
  lines.forEach((raw, i) => {
    const line = plain(raw);
    const run = /^\s*=== RUN\s+(\S+)/.exec(line)?.[1];
    if (run) runs.set(run, i);
    if (SUMMARY.test(line)) {
      failing = false;
      keep.add(i);
      return;
    }
    if (FAILING.test(line)) {
      failing = true;
      // Go prints a test's own output between its RUN line and its FAIL line.
      const started = runs.get(/--- FAIL: (\S+)/.exec(line)?.[1]);
      if (started !== undefined) for (let k = started; k < i; k++) keep.add(k);
    } else if (PASSING.test(line)) failing = false;
    if (failing) keep.add(i);
  });
  return keep;
}
// [SCOPE 093 / T021] END

// [SCOPE 093 / T021] BEGIN — command output: head, marker, numbered lines from the middle, tail
export function cutCommand(lines, { limit, command = '' }) {
  const head = take(lines, limit * SHARE.head);
  const tail = take(lines.slice(head.lines.length), limit * SHARE.tail, { fromEnd: true });
  const start = head.lines.length;
  const end = lines.length - tail.lines.length;
  const inFull = isTestRun(command, lines) ? testLines(lines) : new Set();
  const numbered = [];
  let cut = head.cut + tail.cut;
  let errors = 0;
  let errorsShown = 0;
  let left = limit * SHARE.errors;
  for (let i = start; i < end; i++) {
    if (inFull.has(i)) {
      numbered.push(`${i + 1}: ${lines[i]}`);
    } else if (looksLikeError(plain(lines[i]))) {
      errors++;
      const shown = cutLine(lines[i], MAX_LINE);
      left -= shown.length;
      if (left < 0) continue;
      errorsShown++;
      if (shown !== lines[i]) cut++;
      numbered.push(`${i + 1}: ${shown}`);
    }
  }
  const notes = [
    ...(numbered.length ? ['except those below that start with their line number'] : []),
    ...(errors > errorsShown ? [`${errors - errorsShown} more lines that look like errors are not shown`] : []),
    ...cutNote(cut),
  ];
  // A failing test that reaches into the head or tail must be whole there too.
  const whole = (shown, at) => shown.map((line, k) => (inFull.has(at + k) ? lines[at + k] : line));
  return { before: whole(head.lines, 0), after: [...numbered, ...whole(tail.lines, end)], total: lines.length, hidden: end - start - numbered.length, from: start + 1, to: end, notes };
}
// [SCOPE 093 / T021] END

// [SCOPE 093 / T021] BEGIN — search results: the first ones, and the rest counted per file. `fileOf` gives a line's file, or null
export function cutSearch(lines, { limit, fileOf, countOf = () => 1 }) {
  const first = take(lines, limit * SHARE.search);
  const start = first.lines.length;
  const counts = new Map();
  for (const line of lines.slice(start)) {
    const file = fileOf(line);
    if (file) counts.set(file, (counts.get(file) ?? 0) + countOf(line));
  }
  const listed = [...counts].slice(0, MAX_FILES_LISTED);
  const rest = [...counts].slice(MAX_FILES_LISTED);
  const notes = [];
  if (listed.length) {
    const more = rest.length ? `, and ${rest.reduce((n, [, c]) => n + c, 0)} in ${rest.length} more files` : '';
    notes.push(`matches not shown, per file: ${listed.map(([file, n]) => `${file} ${n}`).join(', ')}${more}`);
  }
  return { before: first.lines, after: [], total: lines.length, hidden: lines.length - start, from: start + 1, to: lines.length, notes: [...notes, ...cutNote(first.cut)] };
}
// [SCOPE 093 / T021] END
