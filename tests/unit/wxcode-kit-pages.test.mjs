/**
 * [SPEC 176 / T006] No page of the wxCode Kit tells the person to run what was left out (FR-006).
 *
 * The tests use a small tree in a temporary folder. The real manifest is checked against a real tree
 * only when WXCODE_KIT_SOURCE names one, such as one `check-wxcode-kit.mjs --keep` left: between two
 * releases this repository is older than wxKanban, whose text the rewrites and allowances follow.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyRewrites, findPackageImports, findPageProblems, gatherKitFiles, measureFiles, readEditionManifest, readKitText,
  reportEditionGates, runEditionGates, selectEditionFiles, stageEdition,
} from '../../scripts/build-release.mjs';
import { MASKER, putMasker, SESSION_SCRIPTS } from './wxcode-kit-masker-stand-in.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(REPO, 'scripts', 'build-release.mjs');
const MANIFEST = path.join(REPO, 'editions', 'wxcode.json');
const SOURCE = process.env.WXCODE_KIT_SOURCE ? path.resolve(process.env.WXCODE_KIT_SOURCE) : null;

const SKILLS = ['wxConversion', 'cwConversion', 'vbConversion', 'wxConversionScope', 'cwConversionScope', 'vbConversionScope'];
const PAGE = '.claude/commands/start.md';
const CONNECT = { name: 'connect', find: 'Run `node scripts/init.mjs`.', replace: 'wxcode connects this project.' };

let tmp;
let tree;

// [SCOPE 176 / T006] BEGIN — writes a file into the temporary source tree
function put(rel, text) {
  const to = path.join(tree, rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, text);
}
// [SCOPE 176 / T006] END

// [SCOPE 176 / T006] BEGIN — a manifest for the temporary tree, with changes
function manifestWith(change = {}) {
  return {
    edition: 'wxcode',
    keepFolders: ['.claude'],
    keep: ['scripts/kept.mjs', MASKER, ...SESSION_SCRIPTS],
    leaveOut: ['.claude/skills/wxPreTest', '.claude/commands/preTest.md'],
    rewrites: [],
    allowances: [],
    limits: { files: 600, bytes: 6000000 },
    ...change,
  };
}
// [SCOPE 176 / T006] END

// [SCOPE 176 / T006] BEGIN — writes a manifest and returns its path
function writeManifest(change) {
  const file = path.join(tmp, 'manifest.json');
  fs.writeFileSync(file, JSON.stringify(manifestWith(change)));
  return file;
}
// [SCOPE 176 / T006] END

// [SCOPE 176 / T006] BEGIN — selects and rewrites the temporary tree, then returns what the page gate says
async function pageGate(change) {
  const manifest = manifestWith(change);
  const { selected, leftOut } = selectEditionFiles(await gatherKitFiles(tree), manifest);
  const { files } = applyRewrites(selected, manifest);
  const found = findPageProblems(files, manifest, leftOut);
  const result = runEditionGates(files, manifest, [{ name: 'pages', title: 'pages', find: findPageProblems }], leftOut)[0];
  return { ...result, hits: found.findings.map((f) => `${f.file}:${f.line} ${f.what}`) };
}
// [SCOPE 176 / T006] END

// [SCOPE 176 / T006] BEGIN — an allowance of the page gate for the test page
function allow(allows, change = {}) {
  return { gate: 'pages', file: PAGE, allows, reason: 'for the test', ...change };
}
// [SCOPE 176 / T006] END

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wxcode-pages-'));
  tree = path.join(tmp, 'tree');
  put('package.json', JSON.stringify({ name: 'stand-in', version: '9.9.9', scripts: {} }));
  for (const rel of [
    'package-lock.json', 'scripts/init.mjs', 'scripts/kit-start.mjs', 'bin/wxkanban-agent', 'README_MAC_OS.md', '.vscode/tasks.json',
    'wxkanban-agent/apps/run.mjs', '.claude/commands/preTest.md', '.claude/skills/wxPreTest/SKILL.md',
    '.claude/commands/buildscope.md', ...SKILLS.map((name) => `.claude/${name}/SKILL.md`),
  ]) put(rel, 'plain text\n');
  put('scripts/kept.mjs', '// kept\n');
  putMasker(put);
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('the page gate', () => {
  it('fails with file and line for a left-out path, the agent\'s command line and npm install', async () => {
    put(PAGE, 'First line.\nRun `node scripts/init.mjs`.\nThen `wxkanban-agent implement 1/T1`.\n\nLast, `npm install`.\n');
    const { failures } = await pageGate();
    expect(failures).toEqual([
      `${PAGE}:2: names scripts/init.mjs, which the wxCode Kit does not hold`,
      `${PAGE}:3: names wxkanban-agent, which the wxCode Kit does not hold`,
      `${PAGE}:5: says "npm install", and the wxCode Kit needs no npm install`,
    ]);
  });

  it.each([
    ['the bare name of a left-out script', 'start it with kit-start.mjs', 'kit-start.mjs'],
    ['a whole path in the agent\'s folder, once', 'node wxkanban-agent/apps/run.mjs --x', 'wxkanban-agent/apps/run.mjs'],
    ['a left-out skill\'s folder', 'read .claude/skills/wxPreTest/SKILL.md', '.claude/skills/wxPreTest/SKILL.md'],
    ['a left-out skill\'s name', 'run /wxPreTest', 'wxPreTest'],
    ['a left-out command\'s name', 'run /preTest --nightly', 'preTest'],
    ['a left-out root file', 'see README_MAC_OS.md.', 'README_MAC_OS.md'],
    ['a file of a left-out folder', 'see .vscode/tasks.json', '.vscode/tasks.json'],
    ['npm i', 'npm i -D vitest', 'npm install'],
    ['npm ci', 'npm ci', 'npm install'],
    ['npm add', 'npm add left-pad', 'npm install'],
  ])('finds %s', async (_name, text, what) => {
    put(PAGE, `${text}\n`);
    expect((await pageGate()).hits).toEqual([`${PAGE}:1 ${what}`]);
  });

  it.each([
    ['a kept script with the name of a left-out one', 'node .claude/skills/own/init.mjs'],
    ['a longer name', 'my-wxkanban-agent2, pnpm-install and scripts/init.mjs2'],
    ['another npm command', 'npm run build, npm init'],
    ['an ordinary word that is a folder\'s name', 'the bin folder'],
  ])('lets through %s', async (_name, text) => {
    put('.claude/skills/own/init.mjs', '// kept\n');
    put(PAGE, `${text}\n`);
    expect((await pageGate()).hits).toEqual([]);
  });

  it('reads scripts and every other kept text file, and skips a file that is not text', async () => {
    put('.claude/hooks/a.mjs', '// see scripts/init.mjs\n');
    put('.claude/hooks/b.json', '{ "x": "wxkanban-agent" }\n');
    put('.claude/img/c.bin', Buffer.from('\0scripts/init.mjs'));
    expect((await pageGate()).hits.sort()).toEqual(['.claude/hooks/a.mjs:1 scripts/init.mjs', '.claude/hooks/b.json:1 wxkanban-agent']);
  });

  it('finds a path that is left out later, with no change to the gate', async () => {
    put('scripts/brand-new.mjs', '\n');
    put(PAGE, 'run scripts/brand-new.mjs\n');
    expect((await pageGate()).hits).toEqual([`${PAGE}:1 scripts/brand-new.mjs`]);
  });

  it('takes a project file\'s name as the project\'s own, and refuses one that is not left out', async () => {
    put(PAGE, 'read package.json\n');
    expect((await pageGate()).hits).toEqual([`${PAGE}:1 package.json`]);
    const own = (name) => ({ projectFiles: [{ path: name, reason: 'for the test' }] });
    expect((await pageGate(own('package.json'))).failures).toEqual([]);
    expect((await pageGate({ projectFiles: [...own('package.json').projectFiles, ...own('gone.json').projectFiles] })).failures)
      .toEqual(['the edition manifest: "projectFiles" names gone.json, which is not a left-out file']);
  });
});

describe('the page gate, on npm script names', () => {
  beforeEach(() => {
    put('package.json', JSON.stringify({ name: 'stand-in', version: '9.9.9', scripts: { watermark: 'x', test: 'x', 'dev:server': 'x', 'kit:stop': 'x' } }));
    put('wxkanban-agent/package.json', JSON.stringify({ name: 'agent', scripts: { transfer: 'x' } }));
  });

  it('fails with file and line for a script of any left-out package.json, and for a kit: name', async () => {
    put(PAGE, 'First line.\nRun `npm run watermark -- a.md`.\n\nOr `npm run transfer`.\nThen kit:store-token.\n');
    const { failures } = await pageGate();
    expect(failures).toEqual([
      `${PAGE}:2: names npm run watermark, a script the wxCode Kit does not hold`,
      `${PAGE}:4: names npm run transfer, a script the wxCode Kit does not hold`,
      `${PAGE}:5: names kit:store-token, a script the wxCode Kit does not hold`,
    ]);
  });

  it.each([
    ['a name with a colon', 'npm run dev:server.', 'npm run dev:server'],
    ['run-script', 'npm run-script test', 'npm run test'],
    ['an option before run', 'npm --prefix wx run transfer', 'npm run transfer'],
    ['an option after run', 'npm run --silent test', 'npm run test'],
    ['a name on the next line of a comment', 'npm run\n// watermark', 'npm run watermark'],
    ['a kit: script, once', 'npm run kit:stop', 'kit:stop'],
    ['a kit: name no package.json has', 'the `kit:configure` step', 'kit:configure'],
  ])('finds %s', async (_name, text, what) => {
    put(PAGE, `${text}\n`);
    expect((await pageGate()).hits).toEqual([`${PAGE}:1 ${what}`]);
  });

  it.each([
    ['a name no left-out package.json has', 'npm run dev, npm run check-types'],
    ['a longer name', 'npm run test:own, npm run watermark-all, pnpm run test'],
    ['npm test, the project\'s own', 'npm test'],
    ['a word that ends in kit, and the label Kit:', 'toolkit:stop, Kit: ready'],
  ])('lets through %s', async (_name, text) => {
    put(PAGE, `${text}\n`);
    expect((await pageGate()).hits).toEqual([]);
  });

  it('an allowance lets one name through, and no other', async () => {
    put(PAGE, 'npm run test\nkit:stop\nnpm run watermark\n');
    const { failures, allowed } = await pageGate({ allowances: [allow('npm run test'), allow('kit:stop')] });
    expect(allowed).toBe(2);
    expect(failures).toEqual([expect.stringContaining(`${PAGE}:3: names npm run watermark`)]);
  });
});

describe('an allowance', () => {
  it('with a reason lets only its own file and text through', async () => {
    put(PAGE, 'scripts/init.mjs\nwxkanban-agent\nscripts/init.mjs\n');
    put('.claude/commands/other.md', 'scripts/init.mjs\n');
    const { failures, allowed } = await pageGate({ allowances: [allow('scripts/init.mjs')] });
    expect(allowed).toBe(2);
    expect(failures).toEqual([
      expect.stringContaining('.claude/commands/other.md:1: names scripts/init.mjs'),
      expect.stringContaining(`${PAGE}:2: names wxkanban-agent`),
    ]);
  });

  it('without a reason is refused', () => {
    expect(() => readEditionManifest(writeManifest({ allowances: [allow('scripts/init.mjs', { reason: ' ' })] }))).toThrow('has no reason');
  });

  it('that matches nothing is refused', async () => {
    put(PAGE, 'nothing here\n');
    const { failures } = await pageGate({ allowances: [allow('scripts/init.mjs')] });
    expect(failures).toEqual([`the allowance of "scripts/init.mjs" in ${PAGE} matches nothing`]);
  });
});

describe('a rewrite', () => {
  it('that matches nothing stops the build and is named', () => {
    put(PAGE, 'Run `node scripts/init.mjs`.\n');
    const run = (rewrites) => spawnSync(process.execPath, [SCRIPT, '--dry-run', '--source', tree, '--manifest', writeManifest({ rewrites })], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const stale = run([CONNECT, { name: 'gone rule', find: 'text that is nowhere', replace: '' }]);
    expect(stale.status).toBe(1);
    expect(stale.stdout).toContain('the rewrite "gone rule" matches nothing in any kept file');
    expect(stale.stdout).not.toContain('"connect" matches nothing');
    // The same build passes with the stale rule gone, and fails on the page without the good one.
    expect(run([CONNECT]).status).toBe(0);
    const open = run([]);
    expect(open.status).toBe(1);
    expect(open.stdout).toContain(`${PAGE}:1: names scripts/init.mjs`);
  });

  it('changes the wxCode Kit\'s page, and leaves the original kit the source bytes', async () => {
    const source = '# Start\r\nRun `node scripts/init.mjs`. Price: $& — done\n';
    put(PAGE, source);
    const files = await gatherKitFiles(tree);
    const packed = stageEdition(files, writeManifest({ rewrites: [{ ...CONNECT, replace: 'wxcode connects it, for $& $1.' }] }));
    const page = (list) => list.find((f) => f.rel === PAGE);

    expect(readKitText(page(packed))).toBe('# Start\r\nwxcode connects it, for $& $1. Price: $& — done\n');
    // The original kit packs the gathered entries from disk.
    expect(page(files)).toEqual({ full: path.join(tree, PAGE), rel: PAGE });
    expect(fs.readFileSync(page(files).full)).toEqual(Buffer.from(source));
    expect(packed.filter((f) => f.text !== undefined).map((f) => f.rel)).toEqual([PAGE]);
  });

  it('applies to every kept file that holds the text, in order, and never to a left-out file', () => {
    put(PAGE, 'one one\n');
    put('.claude/commands/other.md', 'one\n');
    put('.claude/commands/preTest.md', 'one\n');
    return gatherKitFiles(tree).then((files) => {
      const manifest = manifestWith({ rewrites: [{ name: 'a', find: 'one', replace: 'two' }, { name: 'b', find: 'two', replace: 'six' }] });
      const { files: packed, problems } = applyRewrites(selectEditionFiles(files, manifest).selected, manifest);
      expect(problems).toEqual([]);
      expect(packed.filter((f) => f.text !== undefined).map((f) => [f.rel, f.text]).sort())
        .toEqual([['.claude/commands/other.md', 'six\n'], [PAGE, 'six six\n']]);
    });
  });

  it('is what the other gates and the size read', async () => {
    put('.claude/hooks/a.mjs', "import 'left-pad';\n");
    const manifest = manifestWith({ rewrites: [{ name: 'built-in', find: "'left-pad'", replace: "'node:fs'" }] });
    const { selected } = selectEditionFiles(await gatherKitFiles(tree), manifest);
    const { files } = applyRewrites(selected, manifest);
    expect(findPackageImports(selected).findings).toHaveLength(1);
    expect(findPackageImports(files).findings).toEqual([]);
    expect(measureFiles(files).bytes).toBe(measureFiles(selected).bytes - 1);
  });

  it('leaves a file that is not valid text as it is', async () => {
    put('.claude/img/c.bin', Buffer.concat([Buffer.from('one'), Buffer.from([0xff, 0xfe])]));
    const manifest = manifestWith({ rewrites: [{ name: 'a', find: 'one', replace: 'two' }] });
    const { files, problems } = applyRewrites(selectEditionFiles(await gatherKitFiles(tree), manifest).selected, manifest);
    expect(files.some((f) => f.text !== undefined)).toBe(false);
    expect(problems).toHaveLength(1);
  });

  it.each([
    ['no name', { find: 'a', replace: 'b' }, 'has no name'],
    ['nothing to find', { name: 'x', find: '', replace: 'b' }, 'has no find'],
    ['no replacement', { name: 'x', find: 'a' }, 'the rewrite "x" has no replace'],
  ])('with %s is refused', (_name, rule, message) => {
    expect(() => readEditionManifest(writeManifest({ rewrites: [rule] }))).toThrow(message);
  });
});

describe('the real manifest', () => {
  it('has every rewrite in the wxCode Kit\'s own words: none puts back what the gate looks for', () => {
    const { rewrites } = readEditionManifest(MANIFEST);
    expect(rewrites.length).toBeGreaterThan(0);
    // scripts/watermark.mjs is the one script outside the kept folders that a page may send a person to.
    for (const { name, replace } of rewrites) {
      expect(replace, name).not.toMatch(/wxkanban-agent|scripts\/(?!watermark\.mjs\b)|npm (?:i|install|ci|add|run)\b/);
    }
  });

  it('has no allowance that still waits for wording', () => {
    for (const { file, allows, reason } of readEditionManifest(MANIFEST).allowances) {
      expect(reason, `${file}: ${allows}`).not.toMatch(/wording comes from wxcode/);
    }
  });

  it.skipIf(!SOURCE)('keeps the two command folders the same, and every rewritten script whole', async () => {
    const manifest = readEditionManifest(MANIFEST);
    const { files } = applyRewrites(selectEditionFiles(await gatherKitFiles(SOURCE), manifest).selected, manifest);
    const pagesOf = (folder) => Object.fromEntries(files.filter((f) => f.rel.startsWith(`${folder}/`))
      .map((f) => [f.rel.slice(folder.length + 1), readKitText(f)]));
    const { 'ENFORCEMENT_SUMMARY.md': summary, ...pages } = pagesOf('_wxAI/commands');
    expect(summary).toBeDefined();
    expect(Object.keys(pages).length).toBeGreaterThan(0);
    expect(pagesOf('.claude/commands')).toEqual(pages);

    // The messages keep the values they print.
    const textOf = (rel) => readKitText(files.find((f) => f.rel === rel));
    const hook = textOf('_wxAI/routing/forward-hook.mjs');
    expect(hook).toContain('${pending} record(s) waiting to send. wxcode stores the token');
    expect(hook).toContain('(HTTP ${refused}); ${pending} record(s) waiting to send. This folder needs a new project token');
    const scripts = files.filter((f) => f.text !== undefined && f.rel.endsWith('.mjs'));
    expect(scripts.map((f) => f.rel)).toEqual(expect.arrayContaining([
      '_wxAI/routing/forward-hook.mjs', '_wxAI/routing/forward.mjs', '_wxAI/routing/configured-token.mjs', '_wxAI/ref/lib/cli.mjs',
    ]));
    for (const { rel, text } of scripts) {
      const copy = path.join(tmp, 'check.mjs');
      fs.writeFileSync(copy, text);
      const run = spawnSync(process.execPath, ['--check', copy], { encoding: 'utf8', windowsHide: true });
      expect(run.status, `${rel}: ${run.stderr}`).toBe(0);
    }
  });

  it.skipIf(!SOURCE)('leaves no failure on the tree WXCODE_KIT_SOURCE names', async () => {
    const manifest = readEditionManifest(MANIFEST);
    const { selected, leftOut, problems } = selectEditionFiles(await gatherKitFiles(SOURCE), manifest);
    const rewritten = applyRewrites(selected, manifest);
    expect([...problems, ...rewritten.problems]).toEqual([]);
    const results = runEditionGates(rewritten.files, manifest, undefined, leftOut);
    expect(results.flatMap((r) => r.failures)).toEqual([]);
    expect(() => reportEditionGates(results)).not.toThrow();
    // With no rewrite the same tree fails, so the rewrites are what closes the gap.
    expect(findPageProblems(selected, manifest, leftOut).findings.length)
      .toBeGreaterThan(findPageProblems(rewritten.files, manifest, leftOut).findings.length);
  });
});
