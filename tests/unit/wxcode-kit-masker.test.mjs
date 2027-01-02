/**
 * [SPEC 176 / T020] The wxCode Kit holds a working secret masker, and the original kit does not change (FR-017).
 *
 * The gate runs on small trees in a temporary folder. The real masker comes from wxKanban with a sync,
 * so here only the real manifest's own lines are read.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyRewrites, findMaskerProblems, gatherKitFiles, readEditionManifest, readKitText, runEditionGates, selectEditionFiles,
  withoutEditionOnlyFiles,
} from '../../scripts/build-release.mjs';
import { FEED, feedText, INBOX, inboxText, MASKER, MASKER_SOURCE, maskerText, putMasker, SOURCE_TEXT } from './wxcode-kit-masker-stand-in.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(REPO, 'scripts', 'build-release.mjs');
const MANIFEST = path.join(REPO, 'editions', 'wxcode.json');
const AGENT_ONLY = [['wxkanban-agent', 'dist']];
const ONLY_THERE = 'in a folder that holds the masker only at _wxAI/remote/redact.cjs';
const SKILLS = ['wxConversion', 'cwConversion', 'vbConversion', 'wxConversionScope', 'cwConversionScope', 'vbConversionScope'];

let tmp;
let tree;

// [SCOPE 176 / T020] BEGIN — writes a file into the temporary source tree
function put(rel, text = 'plain text\n') {
  const to = path.join(tree, rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, text);
}
// [SCOPE 176 / T020] END

// [SCOPE 176 / T020] BEGIN — a manifest for the temporary tree, with changes; written to a file, whose path it returns
function writeManifest(change = {}) {
  const file = path.join(tmp, 'manifest.json');
  fs.writeFileSync(file, JSON.stringify({
    edition: 'wxcode',
    keepFolders: ['_wxAI', '.claude'],
    keep: [],
    leaveOut: [],
    onlyInEdition: [MASKER],
    rewrites: [],
    allowances: [],
    limits: { files: 600, bytes: 6000000 },
    ...change,
  }));
  return file;
}
// [SCOPE 176 / T020] END

// [SCOPE 176 / T020] BEGIN — what the gate says of the temporary tree, through the same runner the build uses
async function maskerGate(change) {
  const manifest = readEditionManifest(writeManifest(change));
  const { selected, leftOut } = selectEditionFiles(await gatherKitFiles(tree), manifest);
  const [result] = runEditionGates(selected, manifest, [{ name: 'masker', title: 'masker', find: findMaskerProblems }], leftOut);
  return result;
}
// [SCOPE 176 / T020] END

// [SCOPE 176 / T020] BEGIN — runs the build's dry run on the temporary tree, colors removed from its output
function dryRun(change) {
  const run = spawnSync(process.execPath, [SCRIPT, '--dry-run', '--source', tree, '--manifest', writeManifest(change)], {
    encoding: 'utf8',
    windowsHide: true,
  });
  // eslint-disable-next-line no-control-regex
  const output = `${run.stdout}${run.stderr}`.replace(/\x1b\[\d+m/g, '');
  return { status: run.status, output, original: [...output.matchAll(/^ {2}\+ {2}(.+)$/gm)].map((match) => match[1]) };
}
// [SCOPE 176 / T020] END

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wxcode-masker-'));
  tree = path.join(tmp, 'tree');
  put('package.json', JSON.stringify({ name: 'stand-in', version: '9.9.9', scripts: {} }));
  for (const rel of ['_wxAI/remote/other.mjs', '.claude/commands/buildscope.md', ...SKILLS.map((name) => `.claude/${name}/SKILL.md`)]) {
    put(rel, '// plain text\n');
  }
  putMasker(put);
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('a file only the wxCode Kit holds', () => {
  it('is taken from the original kit, and nothing else is', async () => {
    const files = await gatherKitFiles(tree);
    const manifest = readEditionManifest(writeManifest());
    const original = withoutEditionOnlyFiles(files, manifest);
    expect(files.filter((f) => !original.includes(f)).map((f) => f.rel)).toEqual([MASKER]);
    expect(original).toEqual(files.filter((f) => f.rel !== MASKER));
    expect(selectEditionFiles(files, manifest).selected.map((f) => f.rel)).toContain(MASKER);
  });

  it('is matched by its whole path', () => {
    const files = [MASKER, `${MASKER}.map`, `old/${MASKER}`].map((rel) => ({ full: rel, rel }));
    expect(withoutEditionOnlyFiles(files, { onlyInEdition: [MASKER] }).map((f) => f.rel)).toEqual([`${MASKER}.map`, `old/${MASKER}`]);
    expect(withoutEditionOnlyFiles(files, {})).toEqual(files);
  });

  it('leaves the original kit\'s list as it is on a tree without it, in the build itself', async () => {
    const { status, output, original } = dryRun();
    expect(status, output).toBe(0);
    fs.rmSync(path.join(tree, MASKER));
    const without = (await gatherKitFiles(tree)).map((f) => f.rel);
    expect(without.length).toBeGreaterThan(0);
    expect(original).toEqual(without);
    expect(output).toContain(`[scan] ${without.length} files staged\n`);
  });

  it.each([
    ['matches no gathered file', { onlyInEdition: [MASKER, '_wxAI/gone.cjs'] }, '"onlyInEdition" entry _wxAI/gone.cjs matches no file in the source tree'],
    ['names a folder', { onlyInEdition: ['_wxAI/remote'] }, '"onlyInEdition" entry _wxAI/remote matches no file in the source tree'],
    ['is not in the wxCode Kit', { onlyInEdition: [MASKER, MASKER_SOURCE] },
      `"onlyInEdition" entry ${MASKER_SOURCE} is not among the wxCode Kit's files, so no kit would hold it`],
  ])('stops the build, with the gates\' results, when its path %s', (_name, change, problem) => {
    const { status, output } = dryRun(change);
    expect(status).toBe(1);
    expect(output).toContain(`✗  ${problem}\n`);
    expect(output).toContain('[gate] wxCode Kit masker');
    expect(output).toContain('1 failure(s) in: manifest');
  });

  it.each([
    ['not a list', MASKER, '"onlyInEdition" must be a list'],
    ['a path that climbs', ['../redact.cjs'], '"onlyInEdition" entry "../redact.cjs" is not a plain path'],
    ['a backslash', ['_wxAI\\redact.cjs'], 'is not a plain path'],
    ['an entry that is no text', [7], '"onlyInEdition" entry 7 is not a plain path'],
  ])('is refused in the manifest when it is %s', (_name, onlyInEdition, message) => {
    expect(() => readEditionManifest(writeManifest({ onlyInEdition }))).toThrow(message);
  });
});

describe('the masker gate', () => {
  it('passes a masker that matches its source and works, whatever the line ends of the source', async () => {
    expect(await maskerGate()).toMatchObject({ checked: 3, failures: [] });
    put(MASKER_SOURCE, SOURCE_TEXT.replace(/\n/g, '\r\n'));
    expect((await maskerGate()).failures).toEqual([]);
  });

  it.each([
    ['is not in the source tree', () => fs.rmSync(path.join(tree, MASKER)), {}, 'the secret masker is not among the wxCode Kit\'s files'],
    ['is left out by the manifest', () => {}, { leaveOut: [MASKER], onlyInEdition: [] }, 'the secret masker is not among the wxCode Kit\'s files'],
    ['has no hash line', () => put(MASKER, maskerText().replace(/^.*\n/, '')), {}, 'it has no "// source-sha256:" line'],
    ['was built from another source', () => put(MASKER_SOURCE, '// changed\n'), {}, `it was not built from this tree's ${MASKER_SOURCE}`],
    ['has no source to compare with', () => fs.rmSync(path.join(tree, MASKER_SOURCE)), {},
      `its source ${MASKER_SOURCE} is not among the left-out files, so it cannot be compared`],
    ['does not parse', () => put(MASKER, `${maskerText()}const = 1;\n`), {}, 'it does not load and run on Node alone (SyntaxError'],
    ['throws on load', () => put(MASKER, `${maskerText()}throw new Error('broken');\n`), {}, 'it does not load and run on Node alone (Error: broken'],
    ['loads a package', () => put(MASKER, `${maskerText()}require('left-pad');\n`), {}, 'it loads "left-pad", which is not part of Node'],
    ['exports no redactSecrets', () => put(MASKER, `${maskerText()}delete exports.redactSecrets;\n`), {}, 'it does not load and run on Node alone (TypeError'],
    ['masks nothing', () => put(MASKER, `${maskerText()}exports.redactSecrets = (text) => ({ text });\n`), {},
      'its redactSecrets does not mask a made-up token'],
    ['returns no text', () => put(MASKER, `${maskerText()}exports.redactSecrets = () => ({});\n`), {},
      'its redactSecrets does not mask a made-up token'],
  ])('fails and names the file when it %s', async (_name, change, manifest, message) => {
    change();
    const { failures } = await maskerGate(manifest);
    expect(failures).toHaveLength(1);
    expect(failures[0].startsWith(`${MASKER}: `), failures[0]).toBe(true);
    expect(failures[0]).toContain(message);
  });

  it('stops the build, and no line of the manifest turns it off', () => {
    fs.rmSync(path.join(tree, MASKER));
    const allowances = ['redact.cjs', MASKER].map((allows) => ({ gate: 'masker', file: MASKER, allows, reason: 'for the test' }));
    for (const change of [{ onlyInEdition: [] }, { onlyInEdition: [], allowances }]) {
      const { status, output } = dryRun(change);
      expect(status).toBe(1);
      expect(output).toContain(`✗  ${MASKER}: the secret masker is not among the wxCode Kit's files\n`);
      expect(output).toMatch(/release blocked — the wxCode Kit has \d failure\(s\) in: masker\n/);
    }
  });
});

// [SPEC 176 / T021] The gate runs the masker through the kit's own two session scripts.
describe('the masker gate and the session scripts', () => {
  it('passes scripts that look in _wxAI/remote first and at the agent\'s built masker second', async () => {
    const both = [['_wxAI', 'remote'], ...AGENT_ONLY];
    put(INBOX, inboxText(both));
    put(FEED, feedText(both));
    expect(await maskerGate()).toMatchObject({ checked: 3, failures: [] });
  });

  it.each([
    ['the room reply looks only at the agent\'s built masker', () => put(INBOX, inboxText(AGENT_ONLY)), [`${INBOX}: its mask step answers no masked text ${ONLY_THERE}`]],
    ['the session feed looks only at the agent\'s built masker', () => put(FEED, feedText(AGENT_ONLY)), [`${FEED}: it writes no masked line ${ONLY_THERE}`]],
    ['both look only at the agent\'s built masker', () => { put(INBOX, inboxText(AGENT_ONLY)); put(FEED, feedText(AGENT_ONLY)); },
      [`${INBOX}: its mask step answers no masked text ${ONLY_THERE}`, `${FEED}: it writes no masked line ${ONLY_THERE}`]],
    ['the room reply does not parse', () => put(INBOX, 'export const = 1;\n'), [`${INBOX}: its mask step answers no masked text ${ONLY_THERE}`]],
    ['the room reply has no mask step', () => put(INBOX, 'export const other = 1;\n'), [`${INBOX}: its mask step answers no masked text ${ONLY_THERE}`]],
    ['the room reply answers the text as it came', () => put(INBOX, 'export const mask = (root, text) => text;\n'),
      [`${INBOX}: its mask step answers no masked text ${ONLY_THERE}`]],
    ['the session feed throws', () => put(FEED, 'throw new Error("broken");\n'), [`${FEED}: it writes no masked line ${ONLY_THERE}`]],
    ['the session feed writes the text as it came', () => put(FEED, feedText().replace('require(path).redactSecrets(text).text', 'text')),
      [`${FEED}: it writes no masked line ${ONLY_THERE}`]],
    ['the room reply is not in the source tree', () => fs.rmSync(path.join(tree, INBOX)),
      [`${INBOX}: it is not among the wxCode Kit's files, so its use of the masker cannot be checked`]],
    ['the session feed is not in the source tree', () => fs.rmSync(path.join(tree, FEED)),
      [`${FEED}: it is not among the wxCode Kit's files, so its use of the masker cannot be checked`]],
  ])('fails and names the script when %s', async (_name, change, expected) => {
    change();
    expect((await maskerGate()).failures).toEqual(expected);
  });

  it('runs the text the wxCode Kit gets, with its rewrites', async () => {
    put(INBOX, inboxText([['_wxAI', 'elsewhere']]));
    const rewrites = [{ name: 'to the kit folder', find: '"elsewhere"', replace: '"remote"' }];
    const manifest = readEditionManifest(writeManifest({ rewrites }));
    const { selected, leftOut } = selectEditionFiles(await gatherKitFiles(tree), manifest);
    const gate = [{ name: 'masker', title: 'masker', find: findMaskerProblems }];
    expect(runEditionGates(selected, manifest, gate, leftOut)[0].failures).toHaveLength(1);
    const { files, problems } = applyRewrites(selected, manifest);
    expect(problems).toEqual([]);
    expect(runEditionGates(files, manifest, gate, leftOut)[0].failures).toEqual([]);
  });

  it('leaves nothing behind in the temporary folder', async () => {
    const before = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('wxcode-kit-masker-'));
    await maskerGate();
    put(FEED, feedText(AGENT_ONLY));
    await maskerGate();
    expect(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('wxcode-kit-masker-'))).toEqual(before);
  });

  it('stops the build, and no line of the manifest turns it off', () => {
    // A folder name the page gate has no word on, so the masker gate is the one that stops the build.
    put(INBOX, inboxText([['built', 'dist']]));
    const allowances = ['redact.cjs', INBOX].map((allows) => ({ gate: 'masker', file: INBOX, allows, reason: 'for the test' }));
    for (const change of [{}, { allowances }]) {
      const { status, output } = dryRun(change);
      expect(status).toBe(1);
      expect(output).toContain(`✗  ${INBOX}: its mask step answers no masked text ${ONLY_THERE}\n`);
      expect(output).toMatch(/release blocked — the wxCode Kit has \d failure\(s\) in: masker\n/);
    }
  });
});

describe('the real manifest', () => {
  it('names the masker as the one file only the wxCode Kit holds', () => {
    expect(readEditionManifest(MANIFEST).onlyInEdition).toEqual([MASKER]);
  });

  it('gives the withheld reply a line that says how to restore the masker', () => {
    const manifest = readEditionManifest(MANIFEST);
    const rewrites = manifest.rewrites.filter((rule) => rule.name === 'W10 withheld reply');
    expect(rewrites).toHaveLength(1);
    put(INBOX, `'Reply withheld: ${rewrites[0].find}'\n`);
    const { files, problems } = applyRewrites([{ full: path.join(tree, INBOX), rel: INBOX }], { ...manifest, rewrites });
    expect(problems).toEqual([]);
    expect(readKitText(files[0])).toBe("'Reply withheld: the secret masker (_wxAI/remote/redact.cjs) is missing, so the reply text was not posted. "
      + "Update the wxCode Kit to restore it.'\n");
  });
});
