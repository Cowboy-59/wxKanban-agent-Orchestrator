/**
 * [SPEC 176 / T007] A release build writes the archives of both editions, or none (FR-001, FR-007, FR-008).
 *
 * Each test runs the real build script as a command on a small tree in a temporary folder. The script
 * is copied into that tree, so the tree's own node_modules decides which archiver it loads: the real
 * one, a stand-in that fails on demand, or none. The tests that read archives need archiver, tar and
 * yauzl. `npm ci` installs them; without it, WXCODE_KIT_ARCHIVER_FROM may name a folder that has them.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MASKER, MASKER_SOURCE, putMasker, SESSION_SCRIPTS } from './wxcode-kit-masker-stand-in.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ARCHIVES = ['kit.tar.gz', 'kit.zip', 'kit-wxcode.tar.gz', 'kit-wxcode.zip'];
const RELEASE_FILES = ARCHIVES.flatMap((name) => [name, `${name}.sha256`]);
const SKILLS = ['wxConversion', 'cwConversion', 'vbConversion', 'wxConversionScope', 'cwConversionScope', 'vbConversionScope'];

// A file for every path FR-003 names.
const LEFT_OUT = [
  'wxkanban-agent/package.json', 'bin/wxkanban-agent', 'bin/wxkanban-agent.cmd', 'scripts/init.mjs', 'scripts/kit-start.mjs',
  'scripts/kit-stop.mjs', 'scripts/kit-status.mjs', 'scripts/setup-gateway.mjs', 'scripts/orchestrator-health-check.mjs',
  'scripts/upgrade-kit.mjs', 'scripts/check-kit-version.mjs', 'scripts/install-cockpit-extension.mjs', 'scripts/build-release.mjs',
  'scripts/check-getting-started-sync.mjs', 'scripts/check-hardcoded-strings.mjs', 'scripts/check-no-pg-in-kit.sh',
  'scripts/check-schema-drift.ts', 'scripts/copy-repo-rules-to-project.js', 'shared/preflight/package.json', 'shared/types/index.ts',
  'README_MAC_OS.md', 'tsconfig.wxdbanalyze.json', 'package.json', 'package-lock.json', '.vscode/tasks.json',
  '_wxAI/skills/wxDBAnalyze/SKILL.md', '_wxAI/skills/wxPreTest/SKILL.md', '_wxAI/skills/wxCreateTestPlan/SKILL.md',
  '_wxAI/commands/wxDBAnalyze.md', '_wxAI/commands/wxCreateTestPlan.md', '_wxAI/commands/sync-starter-kit.md',
  '.claude/commands/wxDBAnalyze.md', '.claude/commands/wxCreateTestPlan.md', '.claude/commands/preTest.md',
  '.claude/commands/sync-starter-kit.md', MASKER_SOURCE,
];
// The masker is the one kept file the original kit does not hold.
const KEPT = [
  MASKER, ...SESSION_SCRIPTS,
  'THIRD-PARTY-NOTICES.md', 'wxAIGit', 'wxAIGit.cmd', '.husky/post-checkout', '.husky/post-merge', 'scripts/install-scope-hooks.mjs',
  'scripts/wxkanban-scope-hook.mjs', 'scripts/watermark.mjs', 'scripts/wxaigit/gitbranch.sh', 'shared/watermark/package.json',
  'shared/watermark/dist/index.js', 'shared/watermark/dist/stamp.js', 'shared/watermark/dist/zero-width.js',
  '_wxAI/commands/buildscope.md', '.claude/commands/buildscope.md', '.claude/commands/start.md', '.claude/hooks/run.mjs',
  ...SKILLS.flatMap((name) => [`.claude/${name}/SKILL.md`, `_wxAI/skills/${name}/SKILL.md`]),
];
const PAGE = '.claude/commands/start.md';
const HOOK = '.claude/hooks/run.mjs';
const REWRITE = { name: 'connect', find: 'node scripts/init.mjs', replace: 'wxcode – connect' };

// Packs nothing. The archive STANDIN_FAILS counts to (from 1) fails in the way STANDIN_HOW says.
const STANDIN_ARCHIVER = `
import { mkdirSync } from 'node:fs';
import { PassThrough } from 'node:stream';
let made = 0;
export default () => {
  const arc = new PassThrough();
  made += 1;
  const how = made === Number(process.env.STANDIN_FAILS) ? process.env.STANDIN_HOW : '';
  arc.append = () => arc;
  arc.finalize = async () => {
    if (how === 'error') arc.destroy(new Error('the disk is full'));
    else if (how === 'warning') arc.emit('warning', new Error('a file is gone'));
    else {
      if (how === 'move') mkdirSync(process.env.STANDIN_BLOCKS + '/in-the-way', { recursive: true });
      arc.end('packed');
    }
  };
  return arc;
};
`;

// [SCOPE 176 / T007] BEGIN — the folder of an installed package, or null
function findPackage(name) {
  for (const folder of [REPO, process.env.WXCODE_KIT_ARCHIVER_FROM]) {
    if (!folder) continue;
    const packages = createRequire(path.join(path.resolve(folder), 'package.json'));
    for (const base of packages.resolve.paths(name)) {
      if (fs.existsSync(path.join(base, name, 'package.json'))) return { folder: path.join(base, name), load: () => packages(name) };
    }
  }
  return null;
}
// [SCOPE 176 / T007] END

const archiver = findPackage('archiver');
const tar = findPackage('tar');
const yauzl = findPackage('yauzl');
// In CI the packages are installed, so a missing one must fail there and not skip.
const canReadArchives = Boolean(archiver && tar && yauzl) || Boolean(process.env.CI);
if (!canReadArchives) {
  process.stderr.write('wxcode-kit-archives: archiver, tar or yauzl is not installed, so the tests that read archives are skipped. '
    + 'Name a folder that has them in WXCODE_KIT_ARCHIVER_FROM.\n');
}

let tmp;
let tree;
let temp;

// [SCOPE 176 / T007] BEGIN — writes a file into the source tree, with its mode
function put(rel, text = 'plain\n', mode = 0o644) {
  const to = path.join(tree, rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, text);
  fs.chmodSync(to, mode);
}
// [SCOPE 176 / T007] END

// [SCOPE 176 / T007] BEGIN — writes the tree's edition manifest: the real lists, with one rewrite and changes
function putManifest(change = {}) {
  const real = JSON.parse(fs.readFileSync(path.join(REPO, 'editions', 'wxcode.json'), 'utf8'));
  put('editions/wxcode.json', JSON.stringify({ ...real, rewrites: [REWRITE], allowances: [], ...change }));
}
// [SCOPE 176 / T007] END

// [SCOPE 176 / T007] BEGIN — puts a package in the tree's node_modules: a link to a folder, or source text
function installArchiver(source) {
  const to = path.join(tree, 'node_modules', 'archiver');
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (source !== STANDIN_ARCHIVER) return fs.symlinkSync(source, to, 'junction');
  put('node_modules/archiver/package.json', '{"type":"module","main":"index.js"}');
  return put('node_modules/archiver/index.js', source);
}
// [SCOPE 176 / T007] END

// [SCOPE 176 / T007] BEGIN — runs the tree's build script, colors removed from its output
function build(args = [], env = {}) {
  const run = spawnSync(process.execPath, [path.join(tree, 'scripts', 'build-release.mjs'), ...args], {
    cwd: tree, encoding: 'utf8', windowsHide: true, env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp, ...env },
  });
  // eslint-disable-next-line no-control-regex
  return { status: run.status, output: `${run.stdout}${run.stderr}`.replace(/\x1b\[\d+m/g, '') };
}
// [SCOPE 176 / T007] END

const released = (rel = '') => path.join(tree, 'releases', 'v9.9.9', rel);
const list = (folder) => (fs.existsSync(folder) ? fs.readdirSync(folder).sort() : []);

// [SCOPE 176 / T007] BEGIN — the entries of an archive as { path: { mode, data } }; a path held twice is an error
async function readArchive(name) {
  const entries = {};
  const add = (rel, mode, chunks) => {
    if (entries[rel]) throw new Error(`${name} holds ${rel} twice`);
    entries[rel] = { mode: mode & 0o777, data: Buffer.concat(chunks) };
  };
  if (name.endsWith('.tar.gz')) {
    await tar.load().list({
      file: released(name),
      onReadEntry: (entry) => {
        const chunks = [];
        entry.on('data', (chunk) => chunks.push(chunk));
        entry.on('end', () => add(entry.path, entry.mode, chunks));
      },
    });
    return entries;
  }
  await new Promise((resolve, reject) => {
    yauzl.load().open(released(name), { lazyEntries: true }, (openError, zip) => {
      if (openError) { reject(openError); return; }
      zip.on('error', reject);
      zip.on('end', resolve);
      zip.on('entry', (entry) => zip.openReadStream(entry, (readError, stream) => {
        if (readError) { reject(readError); return; }
        const chunks = [];
        stream.on('error', reject);
        stream.on('data', (chunk) => chunks.push(chunk));
        stream.on('end', () => { add(entry.fileName, entry.externalFileAttributes >>> 16, chunks); zip.readEntry(); });
      }));
      zip.readEntry();
    });
  });
  return entries;
}
// [SCOPE 176 / T007] END

// [SCOPE 176 / T007] BEGIN — every path under the tree with the bytes and the time of a file
function snapshot() {
  return fs.readdirSync(tree, { recursive: true }).sort().map((rel) => {
    const at = fs.statSync(path.join(tree, rel));
    return at.isDirectory() ? rel : `${rel} ${at.mtimeMs} ${fs.readFileSync(path.join(tree, rel), 'base64')}`;
  });
}
// [SCOPE 176 / T007] END

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wxcode-archives-')));
  tree = path.join(tmp, 'tree');
  temp = path.join(tmp, 'temp');
  fs.mkdirSync(temp);
  for (const rel of [...LEFT_OUT, ...KEPT]) put(rel, rel.endsWith('package.json') ? '{}' : undefined);
  putMasker(put);
  put('package.json', JSON.stringify({ version: '9.9.9', type: 'module', scripts: { 'kit:start': 'node scripts/kit-start.mjs' } }));
  put('scripts/build-release.mjs', fs.readFileSync(path.join(REPO, 'scripts', 'build-release.mjs'), 'utf8'));
  put('scripts/watermark.mjs', 'plain\n', 0o755);
  put(PAGE, 'Run `node scripts/init.mjs`.\n');
  put(HOOK, '// node scripts/init.mjs\n', 0o755);
  putManifest();
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});

describe.skipIf(!canReadArchives)('a whole build', () => {
  beforeEach(() => installArchiver(archiver.folder));

  it('writes 8 files, each .sha256 of its archive, and leaves no temporary folder', () => {
    const { status, output } = build();
    expect(status, output).toBe(0);
    expect(list(released())).toEqual([...RELEASE_FILES].sort());
    expect(list(path.join(tree, 'releases'))).toEqual(['v9.9.9']);
    for (const name of ARCHIVES) {
      const sha = crypto.createHash('sha256').update(fs.readFileSync(released(name))).digest('hex');
      expect(fs.readFileSync(released(`${name}.sha256`), 'utf8')).toBe(`${sha}  ${name}\n`);
    }
    for (const name of RELEASE_FILES) expect(output).toContain(`✓  releases/v9.9.9/${name}\n`);
  });

  it('packs the same wxCode Kit in both formats: the kept files, and no path of FR-003', async () => {
    expect(build().status).toBe(0);
    const fromTar = await readArchive('kit-wxcode.tar.gz');
    expect(Object.keys(fromTar).sort()).toEqual([...KEPT].sort());
    expect(await readArchive('kit-wxcode.zip')).toEqual(fromTar);
    expect(Object.keys(fromTar).filter((rel) => LEFT_OUT.includes(rel))).toEqual([]);
  });

  it('packs the original kit as before: every file, its source bytes, its mode', async () => {
    const executable = ['.husky/post-checkout', '.husky/post-merge', 'scripts/check-no-pg-in-kit.sh', 'scripts/wxaigit/gitbranch.sh', 'wxAIGit'];
    // These two are 0755 on disk; the five above are not, and the build makes them so.
    const onDisk = process.platform === 'win32' ? [] : ['scripts/watermark.mjs', HOOK];
    expect(build().status).toBe(0);
    for (const name of ['kit.tar.gz', 'kit.zip']) {
      const entries = await readArchive(name);
      expect(Object.keys(entries).sort(), name).toEqual([...LEFT_OUT, ...KEPT].filter((rel) => rel !== MASKER).sort());
      expect(Object.keys(entries).filter((rel) => entries[rel].mode === 0o755).sort(), name).toEqual([...executable, ...onDisk].sort());
      for (const [rel, { data }] of Object.entries(entries)) expect(data.equals(fs.readFileSync(path.join(tree, rel))), `${name} ${rel}`).toBe(true);
    }
  });

  it('packs the rewritten text in the wxCode Kit only, with the file\'s own mode', async () => {
    expect(build().status).toBe(0);
    for (const name of ARCHIVES) {
      const entries = await readArchive(name);
      const command = name.startsWith('kit-wxcode') ? REWRITE.replace : REWRITE.find;
      expect(entries[PAGE].data.toString(), name).toBe(`Run \`${command}\`.\n`);
      expect(entries[HOOK].data.toString(), name).toBe(`// ${command}\n`);
      if (process.platform !== 'win32') expect([entries[PAGE].mode, entries[HOOK].mode], name).toEqual([0o644, 0o755]);
    }
  });
});

describe.skipIf(!canReadArchives)('a whole build with the real archiver', () => {
  it.each(['tar', 'zip'])('fails and leaves nothing when a file of the wxCode %s archive is gone', (type) => {
    // The real archiver, asked for one more file that does not exist.
    put('node_modules/archiver/package.json', '{"type":"module","main":"index.js"}');
    put('node_modules/archiver/index.js', `
      import { createRequire } from 'node:module';
      const archiver = createRequire(import.meta.url)(${JSON.stringify(archiver.folder)});
      let made = 0;
      export default (type, options) => {
        const arc = archiver(type, options);
        made += 1;
        return made > 2 && type === '${type}' ? arc.file(${JSON.stringify(path.join(tmp, 'gone.md'))}, { name: 'gone.md' }) : arc;
      };
    `);
    const { status, output } = build();
    expect(status, output).toBe(1);
    expect(output).toMatch(/\[error\] ENOENT.*gone\.md/);
    expect(list(released())).toEqual([]);
    expect(list(path.join(tree, 'releases'))).toEqual([]);
  });
});

describe('a build that fails leaves no archive of either edition', () => {
  // An earlier build of the same version, and a file that is not the build's.
  beforeEach(() => {
    installArchiver(STANDIN_ARCHIVER);
    for (const name of [...RELEASE_FILES, 'notes.txt']) put(`releases/v9.9.9/${name}`, 'earlier\n');
  });

  it('the stand-in archiver alone fails nothing', () => {
    const { status, output } = build();
    expect(status, output).toBe(0);
    expect(list(released())).toEqual([...RELEASE_FILES, 'notes.txt'].sort());
    for (const name of ARCHIVES) expect(fs.readFileSync(released(name), 'utf8')).toBe('packed');
  });

  it.each([1, 2, 3, 4])('when archive %i fails', (count) => {
    const { status, output } = build([], { STANDIN_FAILS: String(count), STANDIN_HOW: 'error' });
    expect(status).toBe(1);
    expect(output).toContain('the disk is full');
    expect(list(released())).toEqual(['notes.txt']);
    expect(list(path.join(tree, 'releases'))).toEqual(['v9.9.9']);
  });

  it('when a file could not be read, which the archiver only warns about', () => {
    const { status, output } = build([], { STANDIN_FAILS: '3', STANDIN_HOW: 'warning' });
    expect(status).toBe(1);
    expect(output).toContain('a file is gone');
    expect(list(released())).toEqual(['notes.txt']);
  });

  it('when the last file cannot be moved into the release folder', () => {
    const { status } = build([], { STANDIN_FAILS: '4', STANDIN_HOW: 'move', STANDIN_BLOCKS: released('kit-wxcode.zip.sha256') });
    expect(status).toBe(1);
    expect(list(released())).toEqual(['notes.txt']);
    expect(list(path.join(tree, 'releases'))).toEqual(['v9.9.9']);
  });

  it.each([
    ['a wxCode Kit gate', () => put('.claude/commands/other.md', 'run scripts/kit-start.mjs\n'), 'release blocked — the wxCode Kit has 1 failure(s) in: pages'],
    ['the size gate', () => putManifest({ limits: { files: 1, bytes: 5200000 } }), 'release blocked — the wxCode Kit has 1 failure(s) in: size'],
    ['the script path gate', () => put('package.json', '{"version":"9.9.9","scripts":{"x":"node scripts/gone.mjs"}}'),
      'release blocked — the archive does not contain every script it advertises'],
    ['the console window gate', () => put('scripts/init.mjs', 'spawnSync("x");\n'),
      'release blocked — a shipped script spawns a visible console window on Windows'],
  ])('when %s fails', (_name, breakTree, message) => {
    breakTree();
    const { status, output } = build();
    expect(status).toBe(1);
    expect(output).toContain(`[error] ${message}\n`);
    expect(output).not.toContain('[pack]');
    expect(list(released())).toEqual(['notes.txt']);
  });

  it('when the archiver is not installed', () => {
    fs.rmSync(path.join(tree, 'node_modules'), { recursive: true });
    // A folder above the temporary one could hold an archiver; an empty package here hides it.
    put('node_modules/archiver/package.json', '{"type":"module","main":"gone.js"}');
    expect(build().status).toBe(1);
    expect(list(released())).toEqual(['notes.txt']);
    expect(list(path.join(tree, 'releases'))).toEqual(['v9.9.9']);
  });
});

describe('the size gate', () => {
  it('prints the count and the bytes, passes at the limit, and says by how much a lower limit is passed', () => {
    const first = build(['--dry-run']);
    expect(first.status, first.output).toBe(0);
    const [, files, bytes] = first.output.match(/size — (\d+) of at most 540 files, (\d+) of at most 5200000 bytes/).map(Number);
    expect(files).toBe(KEPT.length);
    // The rewritten text counts, in bytes and not in characters.
    const added = 2 * (Buffer.byteLength(REWRITE.replace) - Buffer.byteLength(REWRITE.find));
    expect(bytes).toBe(KEPT.reduce((sum, rel) => sum + fs.statSync(path.join(tree, rel)).size, added));

    putManifest({ limits: { files, bytes } });
    expect(build(['--dry-run']).status).toBe(0);

    putManifest({ limits: { files: files - 2, bytes } });
    const tooMany = build(['--dry-run']);
    expect(tooMany.status).toBe(1);
    expect(tooMany.output).toContain(`✗  ${files} files, and the limit is ${files - 2}: 2 over\n`);
    expect(tooMany.output).not.toContain('bytes, and the limit');

    putManifest({ limits: { files, bytes: bytes - 7 } });
    const tooBig = build(['--dry-run']);
    expect(tooBig.status).toBe(1);
    expect(tooBig.output).toContain(`✗  ${bytes} bytes, and the limit is ${bytes - 7}: 7 over\n`);
  });
});

describe('the dry run', () => {
  const gateLines = (output) => output.split('\n').filter((line) => line.startsWith('[gate]'));
  const GATES = [
    'script path(s)', 'shipped script(s)', 'wxCode Kit manifest', 'wxCode Kit rewrites', 'wxCode Kit node-only', 'wxCode Kit typescript',
    'wxCode Kit pages', 'wxCode Kit masker', 'wxCode Kit size',
  ];

  it('prints one line per gate and writes nothing, also where an earlier build left its archives', () => {
    for (const name of RELEASE_FILES) put(`releases/v9.9.9/${name}`, 'earlier\n');
    const before = snapshot();
    const { status, output } = build(['--dry-run']);
    expect(status, output).toBe(0);
    expect(gateLines(output)).toEqual(GATES.map((gate) => expect.stringContaining(gate)));
    expect(snapshot()).toEqual(before);
    expect(list(temp)).toEqual([]);
  });

  it('reports every gate, each with its own words, when several fail', () => {
    put('package.json', '{"version":"9.9.9","scripts":{"start":"node scripts/gone.mjs"}}');
    put('scripts/init.mjs', 'spawnSync("x");\n');
    put('.claude/commands/other.md', 'run scripts/kit-start.mjs\n');
    putManifest({ limits: { files: 1, bytes: 1 } });
    const before = snapshot();
    const { status, output } = build(['--dry-run']);
    expect(status).toBe(1);
    expect(gateLines(output)).toEqual(GATES.map((gate) => expect.stringContaining(gate)));
    for (const text of [
      '[gate] 1 package.json script path(s) are not in the archive:\n    ✗  start  →  scripts/gone.mjs\n  Fix by shipping the file',
      '[gate] 1 shipped script(s) spawn without windowsHide:\n    ✗  scripts/init.mjs  —  1 spawn site(s), 0 windowsHide\n  On Windows each',
      '    ✗  .claude/commands/other.md:1: names scripts/kit-start.mjs',
      'every script it advertises; release blocked — a shipped script spawns a visible console window on Windows; '
        + 'release blocked — the wxCode Kit has 3 failure(s) in: pages, size',
    ]) expect(output).toContain(text);
    expect(snapshot()).toEqual(before);
    expect(list(temp)).toEqual([]);
  });

  it('still reports the original kit\'s gates when the edition manifest cannot be read', () => {
    put('editions/wxcode.json', 'not json');
    const { status, output } = build(['--dry-run']);
    expect(status).toBe(1);
    expect(gateLines(output)).toEqual(GATES.slice(0, 3).map((gate) => expect.stringContaining(gate)));
    expect(output).toContain('cannot be read');
  });
});

describe('the workflows', () => {
  const workflow = (name) => fs.readFileSync(path.join(REPO, '.github', 'workflows', name), 'utf8');

  it('release.yml uploads the 8 files', () => {
    const uploaded = [...workflow('release.yml').matchAll(/^ +releases\/\$\{\{ inputs\.version \}\}\/(\S+)$/gm)].map((match) => match[1]);
    expect(uploaded).toEqual(RELEASE_FILES);
  });

  it('kit-tests.yml runs the wxCode Kit tests on every push', () => {
    const text = workflow('kit-tests.yml');
    expect(text).toMatch(/^on: push$/m);
    expect(text).toContain('run: npx vitest run tests/unit/wxcode-kit-*.test.mjs');
  });
});
