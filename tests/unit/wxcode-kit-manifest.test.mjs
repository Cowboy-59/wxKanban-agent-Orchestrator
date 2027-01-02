/**
 * [SPEC 176 / T001] The wxCode Kit's edition manifest and file selection (FR-002, FR-003, FR-004).
 *
 * Two sources are used. `realFiles` is what the build gathers from this repository, with stand-ins for
 * the built files a checkout does not hold, so the real manifest is checked against the real tree. The
 * command-line tests run the script on a small temporary tree: the real build would run npm and tsc.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  gatherKitFiles, isUnderEntry, kitFileMode, parseBuildOptions, PROTECTED_SKILLS, readEditionManifest, selectEditionFiles,
} from '../../scripts/build-release.mjs';
import { MASKER, putMasker } from './wxcode-kit-masker-stand-in.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(REPO, 'scripts', 'build-release.mjs');
const MANIFEST = path.join(REPO, 'editions', 'wxcode.json');

// Fixed copies of wxcode's lists as of kit 1.7.128 (wxkanban-sidecar/src/kitWithoutAgent.ts).
const KIT_AGENT_PATHS = [
  'wxkanban-agent/apps/remote-bridge',
  'wxkanban-agent/dist/remote-bridge.cjs',
  'wxkanban-agent/dist/remote-bridge.cjs.map',
  'wxkanban-agent/dist/transfer-to-agent.cjs',
  'wxkanban-agent/dist/transfer-to-agent.cjs.map',
  'wxkanban-agent/dist/agent-command.cjs',
  'wxkanban-agent/dist/agent-command.cjs.map',
  'wxkanban-agent',
  'bin/wxkanban-agent',
  'bin/wxkanban-agent.cmd',
  'shared/preflight',
  'shared/types',
  'shared/watermark/package-lock.json',
  'shared/watermark/tsconfig.tsbuildinfo',
  'scripts/init.mjs',
  'scripts/kit-start.mjs',
  'scripts/kit-status.mjs',
  'scripts/kit-stop.mjs',
  'scripts/setup-gateway.mjs',
  'scripts/orchestrator-health-check.mjs',
  'scripts/upgrade-kit.mjs',
  'scripts/check-kit-version.mjs',
  'scripts/install-cockpit-extension.mjs',
  'scripts/build-release.mjs',
  'scripts/check-getting-started-sync.mjs',
  'scripts/check-hardcoded-strings.mjs',
  'scripts/check-no-pg-in-kit.sh',
  'scripts/check-schema-drift.ts',
  'scripts/copy-repo-rules-to-project.js',
  'README_MAC_OS.md',
  'tsconfig.wxdbanalyze.json',
];
const KIT_NEVER_WRITTEN = ['package.json', 'package-lock.json', '.vscode'];

// What FR-003 names beyond wxcode's lists: the three database skills and the pages that start them.
const DATABASE_SKILL_PATHS = [
  '_wxAI/skills/wxDBAnalyze',
  '_wxAI/skills/wxPreTest',
  '_wxAI/skills/wxCreateTestPlan',
  '_wxAI/commands/wxDBAnalyze.md',
  '_wxAI/commands/wxCreateTestPlan.md',
  '.claude/commands/wxDBAnalyze.md',
  '.claude/commands/wxCreateTestPlan.md',
  '.claude/commands/preTest.md',
];

// The pages whose only job is to update or re-install the kit (FR-006).
const KIT_UPDATE_PAGES = ['_wxAI/commands/sync-starter-kit.md', '.claude/commands/sync-starter-kit.md'];

const CONVERSION_SKILLS =PROTECTED_SKILLS.filter((name) => name !== 'buildscope');

let realFiles;
let manifest;
let tmp;

// [SCOPE 176 / T001] BEGIN — a gathered file that is not on disk
function standIn(rel) {
  return { full: path.join(REPO, rel), rel };
}
// [SCOPE 176 / T001] END

// [SCOPE 176 / T001] BEGIN — the paths of a selection made from the real manifest or a changed copy
function selectedPaths(files, change = {}) {
  return selectEditionFiles(files, { ...manifest, ...change }).selected.map((f) => f.rel);
}
// [SCOPE 176 / T001] END

// [SCOPE 176 / T001] BEGIN — writes a file into the temporary tree, with its folders
function put(rel, text = `${rel}\n`) {
  const to = path.join(tmp, 'tree', rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, text);
}
// [SCOPE 176 / T001] END

// [SCOPE 176 / T001] BEGIN — a small source tree holding one file for every manifest entry
// [SCOPE 176 / T006] MODIFIED-BY — holds the kit update pages
function makeTree() {
  put('package.json', JSON.stringify({ name: 'stand-in', version: '9.9.9', scripts: {} }));
  for (const rel of [
    'package-lock.json', 'THIRD-PARTY-NOTICES.md', 'wxAIGit', 'wxAIGit.cmd', 'README_MAC_OS.md', '.vscode/tasks.json',
    '.husky/post-checkout', '.husky/post-merge', 'bin/wxkanban-agent', 'wxkanban-agent/package.json',
    'scripts/init.mjs', 'scripts/install-scope-hooks.mjs', 'scripts/wxkanban-scope-hook.mjs', 'scripts/watermark.mjs',
    'scripts/wxaigit/gitbranch.sh', 'shared/watermark/package.json', 'shared/watermark/dist/index.js',
    'shared/watermark/dist/stamp.js', 'shared/watermark/dist/zero-width.js',
    'shared/watermark/src/index.ts', '_wxAI/commands/buildscope.md', '.claude/commands/buildscope.md', ...KIT_UPDATE_PAGES,
    ...DATABASE_SKILL_PATHS.map((p) => (p.endsWith('.md') ? p : `${p}/SKILL.md`)),
    ...CONVERSION_SKILLS.flatMap((name) => [`.claude/${name}/SKILL.md`, `_wxAI/skills/${name}/SKILL.md`]),
  ]) {
    put(rel, rel.endsWith('package.json') ? '{}' : undefined);
  }
}
// [SCOPE 176 / T001] END

// [SCOPE 176 / T001] BEGIN — runs the build's dry run on the temporary tree, colors removed from its output
function dryRun(...args) {
  const run = spawnSync(process.execPath, [SCRIPT, '--dry-run', '--source', path.join(tmp, 'tree'), ...args], {
    encoding: 'utf8',
    windowsHide: true,
  });
  // eslint-disable-next-line no-control-regex
  return { status: run.status, output: `${run.stdout}${run.stderr}`.replace(/\x1b\[\d+m/g, '') };
}
// [SCOPE 176 / T001] END

beforeAll(async () => {
  manifest = readEditionManifest(MANIFEST);
  realFiles = await gatherKitFiles();
  const have = new Set(realFiles.map((f) => f.rel));
  // The masker comes with the next sync from wxKanban.
  for (const rel of [...['index.js', 'stamp.js', 'zero-width.js', 'index.d.ts'].map((f) => `shared/watermark/dist/${f}`), MASKER]) {
    if (!have.has(rel)) realFiles.push(standIn(rel));
  }
});

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wxcode-kit-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('the edition manifest decides', () => {
  it('the real manifest fits the real tree with no problem', () => {
    expect(selectEditionFiles(realFiles, manifest).problems).toEqual([]);
  });

  it('follows a manifest that names nothing the real one names', () => {
    const files = ['a/x', 'a/z/1', 'b/x', 'b/y', '_wxAI/rules/r.md', 'wxAIGit'].map(standIn);
    const other = { ...manifest, keepFolders: ['a'], keep: ['b/x'], leaveOut: ['a/z'] };
    expect(selectEditionFiles(files, other).selected.map((f) => f.rel)).toEqual(['a/x', 'b/x']);
  });

  it('the build script names no left-out entry and no kept script of its own', () => {
    const code = fs.readFileSync(SCRIPT, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const entries = [...manifest.leaveOut, ...manifest.keep.filter((entry) => entry.includes('/'))];
    expect(entries.filter((entry) => code.includes(entry))).toEqual([]);
  });

  it('does not select a new file under scripts/ or a new top-level folder', () => {
    const files = [...realFiles, standIn('scripts/brand-new.mjs'), standIn('brand-new/readme.md')];
    expect(selectedPaths(files).filter((rel) => rel.includes('brand-new'))).toEqual([]);
  });

  it('selects a path once its left-out entry is removed', () => {
    for (const entry of manifest.leaveOut) {
      expect(selectedPaths(realFiles).some((rel) => isUnderEntry(rel, entry)), entry).toBe(false);
      const without = selectedPaths(realFiles, { leaveOut: manifest.leaveOut.filter((e) => e !== entry) });
      expect(without.some((rel) => isUnderEntry(rel, entry)), entry).toBe(true);
    }
  });

  it('matches whole path parts, not the start of a name', () => {
    expect(isUnderEntry('scripts/wxaigit/gitbranch.sh', 'scripts/wxaigit')).toBe(true);
    expect(isUnderEntry('scripts/wxaigit-old/a.sh', 'scripts/wxaigit')).toBe(false);
  });

  it.each(['keepFolders', 'keep', 'leaveOut'])('names a %s entry that matches no file', (part) => {
    const { problems } = selectEditionFiles(realFiles, { ...manifest, [part]: [...manifest[part], 'gone/away.md'] });
    expect(problems).toEqual([`"${part}" entry gone/away.md matches no file in the source tree`]);
  });

  it.each([
    ['a missing part', (m) => { delete m.leaveOut; }, '"leaveOut" must be a list'],
    ['a path that climbs', (m) => { m.keep.push('../secret'); }, '"../secret"'],
    ['a trailing slash', (m) => { m.keep.push('scripts/'); }, '"scripts/"'],
    ['a limit that is not a number', (m) => { m.limits.files = '600'; }, '"limits.files"'],
  ])('refuses a manifest with %s', (_name, change, message) => {
    const copy = structuredClone(manifest);
    change(copy);
    const file = path.join(tmp, 'manifest.json');
    fs.writeFileSync(file, JSON.stringify(copy));
    expect(() => readEditionManifest(file)).toThrow(message);
  });
});

describe('what is left out and what is kept', () => {
  it('covers every path of wxcode\'s lists and of FR-003', () => {
    const named = [...KIT_AGENT_PATHS, ...KIT_NEVER_WRITTEN, ...DATABASE_SKILL_PATHS, ...KIT_UPDATE_PAGES];
    // Each path also as a file, so one that is a build output or not in this checkout is tested too.
    const selected = selectedPaths([...realFiles, ...named.map(standIn)]);
    for (const entry of named) {
      expect(selected.filter((rel) => isUnderEntry(rel, entry)), entry).toEqual([]);
    }
  });

  it('keeps the protected skills in both places, and the buildscope pages', () => {
    const selected = new Set(selectedPaths(realFiles));
    for (const name of CONVERSION_SKILLS) {
      for (const folder of [`.claude/${name}/`, `_wxAI/skills/${name}/`]) {
        const own = realFiles.filter((f) => f.rel.startsWith(folder));
        expect(own.length, folder).toBeGreaterThan(0);
        expect(own.filter((f) => !selected.has(f.rel)), folder).toEqual([]);
      }
    }
    expect(selected.has('_wxAI/commands/buildscope.md')).toBe(true);
    expect(selected.has('.claude/commands/buildscope.md')).toBe(true);
  });

  it.each(PROTECTED_SKILLS)('refuses a manifest that leaves out %s', (name) => {
    const entry = name === 'buildscope' ? '_wxAI/commands/buildscope.md' : `.claude/${name}`;
    const { problems } = selectEditionFiles(realFiles, { ...manifest, leaveOut: [...manifest.leaveOut, entry] });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`protected skill ${name} must stay`);
  });

  it('refuses a manifest that drops a whole kept folder, and a tree without a protected skill', () => {
    const noClaude = selectEditionFiles(realFiles, { ...manifest, keepFolders: ['_wxAI', '.husky'] });
    expect(noClaude.problems.filter((p) => p.startsWith('protected skill'))).toHaveLength(PROTECTED_SKILLS.length);
    const noSkill = realFiles.filter((f) => !/(^|\/)vbConversion(\/|\.md$)/.test(f.rel));
    expect(selectEditionFiles(noSkill, manifest).problems).toEqual([
      'protected skill vbConversion must stay in every kit edition, and the source tree has no file of it',
    ]);
  });

  it('selects every file a kept script loads by a relative path', () => {
    const selected = new Set(selectedPaths(realFiles));
    const loads = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*|\bnew URL\(\s*)(['"])(\.{1,2}\/[^'"]+)\1/g;
    const missing = [];
    let checked = 0;
    for (const { full, rel } of realFiles) {
      if (!selected.has(rel) || !/\.(mjs|cjs|js)$/.test(rel) || !fs.existsSync(full)) continue;
      // A fixtures file holds sample source as text: the imports in it are data and load nothing.
      if (rel.includes('/fixtures/')) continue;
      const code = fs.readFileSync(full, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      for (const match of code.matchAll(loads)) {
        const target = path.posix.join(path.posix.dirname(rel), match[2]).replace(/\/$/, '');
        checked += 1;
        if (![...selected].some((kept) => isUnderEntry(kept, target))) missing.push(`${rel} -> ${target}`);
      }
    }
    expect(missing).toEqual([]);
    expect(checked).toBeGreaterThan(0);
    // The shell launcher and the git hooks start these by path.
    for (const rel of ['scripts/wxaigit/gitbranch.sh', 'scripts/wxaigit/gitmerge.sh', 'scripts/wxkanban-scope-hook.mjs']) {
      expect(selected.has(rel), rel).toBe(true);
    }
  });

  it('accounts for every gathered file once, kept or in one left-out row', () => {
    const { selected, leftOut } = selectEditionFiles(realFiles, manifest);
    const all = [...selected, ...leftOut.flatMap((row) => row.files)].map((f) => f.rel);
    expect(all.sort()).toEqual(realFiles.map((f) => f.rel).sort());
    const rows = leftOut.map((row) => row.entry);
    expect(rows).toEqual(expect.arrayContaining([...manifest.leaveOut, 'wxkanban-agent', 'scripts/init.mjs', 'shared/watermark/src']));
  });
});

describe('the original kit', () => {
  // The list and the modes the build gave for this tree before the wxCode Kit was added.
  it('has the same file list and modes as before', async () => {
    makeTree();
    for (const rel of [
      '.claude/settings.json', '.claude/worktrees/w/a.md', '.wxai/ref-index/i.json', '_wxAI/.wxai/ref-index/i.json',
      '_wxAI/settings.local.json', '_wxAI/a.log', 'wxkanban-agent/dist/x.cjs', 'scripts/node_modules/p/index.js',
      'editions/wxcode.json', 'other/file.md', 'README.md', '.husky/pre-push',
    ]) put(rel);

    const files = await gatherKitFiles(path.join(tmp, 'tree'));
    const expected = [
      ...KIT_UPDATE_PAGES,
      '.claude/commands/buildscope.md', '.claude/commands/preTest.md', '.claude/commands/wxCreateTestPlan.md',
      '.claude/commands/wxDBAnalyze.md', '.claude/cwConversion/SKILL.md', '.claude/cwConversionScope/SKILL.md',
      '.claude/vbConversion/SKILL.md', '.claude/vbConversionScope/SKILL.md', '.claude/wxConversion/SKILL.md',
      '.claude/wxConversionScope/SKILL.md', '.husky/post-checkout', '.husky/post-merge', '.vscode/tasks.json',
      'README_MAC_OS.md', 'THIRD-PARTY-NOTICES.md', '_wxAI/commands/buildscope.md', '_wxAI/commands/wxCreateTestPlan.md',
      '_wxAI/commands/wxDBAnalyze.md', '_wxAI/skills/cwConversion/SKILL.md', '_wxAI/skills/cwConversionScope/SKILL.md',
      '_wxAI/skills/vbConversion/SKILL.md', '_wxAI/skills/vbConversionScope/SKILL.md', '_wxAI/skills/wxConversion/SKILL.md',
      '_wxAI/skills/wxConversionScope/SKILL.md', '_wxAI/skills/wxCreateTestPlan/SKILL.md', '_wxAI/skills/wxDBAnalyze/SKILL.md',
      '_wxAI/skills/wxPreTest/SKILL.md', 'bin/wxkanban-agent', 'package-lock.json', 'package.json', 'scripts/init.mjs',
      'scripts/install-scope-hooks.mjs', 'scripts/watermark.mjs', 'scripts/wxaigit/gitbranch.sh',
      'scripts/wxkanban-scope-hook.mjs', 'shared/watermark/dist/index.js', 'shared/watermark/dist/stamp.js',
      'shared/watermark/dist/zero-width.js', 'shared/watermark/package.json', 'shared/watermark/src/index.ts', 'wxAIGit', 'wxAIGit.cmd', 'wxkanban-agent/package.json',
    ];
    expect(files.map((f) => f.rel).sort()).toEqual(expected.sort());
    expect(files.filter((f) => kitFileMode(f.rel) === 0o755).map((f) => f.rel).sort())
      .toEqual(['.husky/post-checkout', '.husky/post-merge', 'scripts/wxaigit/gitbranch.sh', 'wxAIGit']);
    expect(files.filter((f) => ![0o755, null].includes(kitFileMode(f.rel)))).toEqual([]);
  });

  it('with no option, builds this repository at its own version and manifest', () => {
    const { version } = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
    expect(parseBuildOptions([])).toEqual({ dryRun: false, sourceRoot: REPO, manifestPath: MANIFEST, version: `v${version}` });
    expect(parseBuildOptions(['--version', '0.1.2', '--dry-run'])).toMatchObject({ dryRun: true, version: 'v0.1.2' });
  });

  it('refuses a path option with no path instead of building the default tree', () => {
    expect(() => parseBuildOptions(['--source'])).toThrow('--source needs a path');
    expect(() => parseBuildOptions(['--manifest', '--dry-run'])).toThrow('--manifest needs a path');
  });
});

describe('the build, run as a command on a stand-in tree', () => {
  it('prints each left-out entry with its file count and bytes, and writes nothing', () => {
    makeTree();
    put('wxkanban-agent/second.txt', '12345');
    putMasker(put);
    // The stand-in pages hold none of the real text, so the real rewrites and allowances match nothing.
    const own = path.join(tmp, 'manifest.json');
    fs.writeFileSync(own, JSON.stringify({ ...manifest, rewrites: [], allowances: [] }));
    const { status, output } = dryRun('--manifest', own);
    expect(output).toContain('v9.9.9');
    expect(output).toContain('-  wxkanban-agent  (3 files, 26 bytes)');
    for (const entry of manifest.leaveOut) expect(output).toContain(`-  ${entry}  (1 files, `);
    expect(output).toContain('files staged for the wxCode Kit');
    expect(status).toBe(0);
    expect(fs.existsSync(path.join(tmp, 'tree', 'releases'))).toBe(false);
  });

  it('fails and names the entry when the source tree\'s own manifest has gone stale', () => {
    makeTree();
    put('editions/wxcode.json', JSON.stringify({ ...manifest, keep: [...manifest.keep, 'scripts/renamed-away.mjs'] }));
    const { status, output } = dryRun();
    expect(status).toBe(1);
    expect(output).toContain('"keep" entry scripts/renamed-away.mjs matches no file');
  });

  it('fails and names the skill when the manifest leaves out a protected one', () => {
    makeTree();
    put('editions/wxcode.json', JSON.stringify({ ...manifest, leaveOut: [...manifest.leaveOut, '_wxAI/skills/cwConversion'] }));
    const { status, output } = dryRun();
    expect(status).toBe(1);
    expect(output).toContain('protected skill cwConversion must stay');
  });

  it('fails when there is no manifest', () => {
    makeTree();
    const { status, output } = dryRun();
    expect(status).toBe(1);
    expect(output).toContain(path.join('editions', 'wxcode.json'));
  });
});
