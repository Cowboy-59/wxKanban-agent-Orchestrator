/**
 * [SPEC 176 / T005] Every script the wxCode Kit keeps runs on Node alone (FR-005, FR-004).
 *
 * The gate tests use small files in a temporary folder. The last test unpacks a whole wxCode Kit and
 * loads every script in it. Its source is this repository, or the tree WXCODE_KIT_SOURCE names, such
 * as one `check-wxcode-kit.mjs --keep` left. Between two releases this repository is older than
 * wxKanban, so on it the test asks that loading fails exactly where the gate says it will.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  applyRewrites, EDITION_GATES, findPackageImports, findTypeScriptFiles, gatherKitFiles, readEditionManifest, reportEditionGates,
  requireBuiltPackages, runEditionGates, selectEditionFiles,
} from '../../scripts/build-release.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(REPO, 'scripts', 'build-release.mjs');
const SOURCE = process.env.WXCODE_KIT_SOURCE ? path.resolve(process.env.WXCODE_KIT_SOURCE) : REPO;

// Loaded before each kept script: some act when loaded, so no process may start and no socket open.
const GUARD = `
import childProcess from 'node:child_process';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
const blocked = () => { throw new Error('blocked by the load test'); };
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) childProcess[name] = blocked;
net.Socket.prototype.connect = blocked;
globalThis.fetch = blocked;
syncBuiltinESMExports();
`;
// Prints the error of a failed load. A script that ends the process, or waits, was found and loaded.
const LOADER = `import(process.env.LOAD_TEST_MODULE).then(() => process.exit(0), (err) => {
  process.stdout.write('LOAD FAILED ' + JSON.stringify({ code: err?.code, message: String(err?.message) }));
  process.exit(0);
});`;

let tmp;

// [SCOPE 176 / T005] BEGIN — writes files into the temporary folder and returns them as gathered files
function kitFiles(texts) {
  return Object.entries(texts).map(([rel, text]) => {
    const full = path.join(tmp, 'tree', rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
    return { full, rel };
  });
}
// [SCOPE 176 / T005] END

// [SCOPE 176 / T005] BEGIN — what the import gate finds in a set of files, as "file -> import"
function findings(texts) {
  return findPackageImports(kitFiles(texts)).findings.map((f) => `${f.file} -> ${f.what}`);
}
// [SCOPE 176 / T005] END

// [SCOPE 176 / T005] BEGIN — loads one script of an unpacked kit in its own process; null, or why it was not found
function loadScript(kit, rel, guard) {
  const home = path.join(tmp, 'home');
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'), LOAD_TEST_MODULE: pathToFileURL(path.join(kit, rel)).href,
  };
  const args = ['--import', pathToFileURL(guard).href, '--input-type=module', '-e', LOADER];
  return new Promise((resolve) => {
    const child = execFile(process.execPath, args, { cwd: kit, env, timeout: 10_000, windowsHide: true }, (_err, stdout) => {
      const failed = stdout.includes('LOAD FAILED ') ? JSON.parse(stdout.slice(stdout.indexOf('LOAD FAILED ') + 12)) : null;
      resolve(/MODULE_NOT_FOUND/.test(failed?.code) ? { rel, message: failed.message } : null);
    });
    child.stdin.end();
  });
}
// [SCOPE 176 / T005] END

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wxcode-node-only-')));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});

describe('the import gate', () => {
  it('names the file and the import of a static import, a re-export and a require', () => {
    expect(findings({
      'a.mjs': '#!/usr/bin/env node\nimport pg from "pg";\n',
      'b.mjs': 'export * from "left-pad";\nexport { x } from "@scope/pkg/sub";\n',
      'c.mjs': 'import\n  "side-effect";\n',
      'd.cjs': 'const chalk = require("chalk");\nconst all = [...require( /* why */ \'spread-me\')];\n',
      'e.js': 'module.exports = () => { return require("lazy"); };\n',
      'f.js': 'import "esm-in-js";\n',
    })).toEqual([
      'a.mjs -> pg', 'b.mjs -> left-pad', 'b.mjs -> @scope/pkg/sub', 'c.mjs -> side-effect', 'd.cjs -> chalk',
      'd.cjs -> spread-me', 'e.js -> lazy', 'f.js -> esm-in-js',
    ]);
  });

  it('passes Node built-ins with and without node:, and refuses a name that only looks like one', () => {
    expect(findings({
      'a.mjs': 'import fs from "fs"; import p from "node:fs/promises"; import path from "path";\n',
      'b.cjs': 'require("node:os"); require("child_process");\n',
      'c.mjs': 'import x from "node:no-such-module";\n',
    })).toEqual(['c.mjs -> node:no-such-module']);
  });

  it('refuses a relative load of a file that is not kept, and passes one that is', () => {
    expect(findings({
      'x/a.mjs': 'import "./kept.mjs"; import "../y/gone.mjs"; import "./kept"; await import("./late.mjs");\n',
      'x/kept.mjs': 'export const here = import.meta.url;\n',
      'x/b.cjs': 'require("./data"); require("../y"); require("./nothing");\n',
      'x/data.json': '{}',
      'y/index.js': 'exports.y = 1;\n',
      'x/up.mjs': 'import "../../outside.mjs";\n',
    })).toEqual([
      'x/a.mjs -> ../y/gone.mjs', 'x/a.mjs -> ./kept', 'x/a.mjs -> ./late.mjs', 'x/b.cjs -> ./nothing', 'x/up.mjs -> ../../outside.mjs',
    ]);
  });

  it('passes a dynamic import of an optional package', () => {
    expect(findings({
      'a.mjs': 'try { await import("puppeteer"); } catch { process.exitCode = 1; }\n',
      'b.mjs': 'const name = "x"; await import(name);\n',
    })).toEqual([]);
  });

  it('does not read sample source in a string, a template, a comment or a regular expression as an import', () => {
    expect(findings({
      'fixture.mjs': [
        'export const a = `import x from "pkg-1";\nconst y = require("pkg-2");\nimport("./gone-1.mjs")`;',
        'export const b = \'import "pkg-3"; require("pkg-4")\';',
        '// require("pkg-5")',
        '/* import "pkg-6"; require("pkg-7") */',
        'export const c = /require("pkg-8")/;',
        'export const d = { require: (x) => x }; d.require("not-a-load");',
        'export const e = `${[1].map(() => "`require(\'pkg-9\')`")}`;',
      ].join('\n'),
      'real.cjs': 'const text = `${require("in-a-template")}`;\n',
    })).toEqual(['real.cjs -> in-a-template']);
  });

  it('refuses a script Node cannot parse, and reads no other kind of file', () => {
    const { checked, findings: found } = findPackageImports(kitFiles({
      'bad.mjs': 'import {{ from "x";\n', 'page.md': 'import x from "pkg";\n', 'tool.py': 'import os\n',
    }));
    expect(checked).toBe(1);
    expect(found).toEqual([expect.objectContaining({ file: 'bad.mjs', what: 'syntax' })]);
  });
});

describe('the TypeScript gate and the allowances', () => {
  const allowance = { gate: 'typescript', file: 'lib/types.d.ts', allows: '.ts', reason: 'read by an editor only' };
  const typescript = (manifest, rels) =>
    runEditionGates(rels.map((rel) => ({ rel, full: rel })), manifest, [EDITION_GATES.find((gate) => gate.name === 'typescript')]);

  it('names every TypeScript file, a .d.ts file too', () => {
    const files = ['a.ts', 'b.d.ts', 'c.tsx', 'd.mts', 'e.cts', 'f.mjs', 'notes.ts.md', 'hosts'].map((rel) => ({ rel, full: rel }));
    expect(findTypeScriptFiles(files).findings.map((f) => f.file)).toEqual(['a.ts', 'b.d.ts', 'c.tsx', 'd.mts', 'e.cts']);
  });

  it('lets through only what the allowance names', () => {
    const [result] = typescript({ allowances: [allowance] }, ['lib/types.d.ts', 'lib/other.ts']);
    expect(result.allowed).toBe(1);
    expect(result.failures).toEqual(['lib/other.ts: a .ts file, which needs a compiler']);
  });

  it('fails an allowance that matches nothing or names no gate', () => {
    expect(typescript({ allowances: [allowance] }, ['a.mjs'])[0].failures).toEqual([
      'the allowance of ".ts" in lib/types.d.ts matches nothing',
    ]);
    const results = typescript({ allowances: [{ ...allowance, gate: 'typo' }] }, ['a.mjs']);
    expect(results.flatMap((r) => r.failures)).toEqual(['the allowance for lib/types.d.ts names no gate there is: typo']);
  });

  it.each(['reason', 'gate', 'file', 'allows'])('refuses a manifest whose allowance has no %s', (field) => {
    const manifest = JSON.parse(fs.readFileSync(path.join(REPO, 'editions', 'wxcode.json'), 'utf8'));
    for (const empty of [undefined, '  ']) {
      const file = path.join(tmp, 'manifest.json');
      fs.writeFileSync(file, JSON.stringify({ ...manifest, allowances: [{ ...allowance, [field]: empty }] }));
      expect(() => readEditionManifest(file)).toThrow(`has no ${field}`);
    }
  });
});

describe('the report and the dry run', () => {
  it('runs every gate, also after one failed or could not run, and then stops the build', () => {
    const gate = (name, find) => ({ name, title: name, find });
    const results = runEditionGates([], { allowances: [] }, [
      gate('one', () => ({ checked: 1, findings: [{ file: 'a', what: 'x', message: 'is wrong' }] })),
      gate('two', () => { throw new Error('broken'); }),
      gate('three', () => ({ checked: 3, findings: [] })),
    ]);
    expect(results.map((r) => r.failures)).toEqual([['a: is wrong'], ['the gate could not run: broken'], []]);
    expect(() => reportEditionGates(results)).toThrow('2 failure(s) in: one, two');
    expect(() => reportEditionGates([results[2]])).not.toThrow();
  });

  it('a dry run lists the failures of every gate together and exits 1', () => {
    kitFiles({
      'package.json': '{"version":"9.9.9"}',
      'editions/wxcode.json': JSON.stringify({
        keepFolders: ['_wxAI'], keep: ['scripts/gone.mjs'], leaveOut: [], rewrites: [], allowances: [], limits: { files: 1, bytes: 1 },
      }),
      '_wxAI/a.mjs': 'import pg from "pg";\n',
      '_wxAI/b.ts': 'export {};\n',
    });
    const run = spawnSync(process.execPath, [SCRIPT, '--dry-run', '--source', path.join(tmp, 'tree')], { encoding: 'utf8', windowsHide: true });
    expect(run.status).toBe(1);
    for (const text of ['entry scripts/gone.mjs matches no file', '_wxAI/a.mjs: import of "pg"', '_wxAI/b.ts: a .ts file']) {
      expect(run.stdout).toContain(text);
    }
  });

  it('a dry run builds no shared package: it names one with no dist, and leaves a built one as it was', () => {
    const built = { 'package.json': '{"version":"9.9.9"}', 'shared/one/package.json': '{"scripts":{"build":"tsc -b"}}', 'shared/one/dist/index.js': 'x' };
    kitFiles({ ...built, 'shared/two/package.json': '{"scripts":{"build":"tsc -b"}}', 'shared/three/package.json': '{}' });
    const tree = path.join(tmp, 'tree');
    const before = fs.readdirSync(tree, { recursive: true });
    const run = spawnSync(process.execPath, [SCRIPT, '--dry-run', '--source', tree], { encoding: 'utf8', windowsHide: true });
    expect(run.status).toBe(1);
    expect(run.stdout).toContain('no dist folder: shared/two');
    expect(run.stdout).not.toContain('Building');
    expect(fs.readdirSync(tree, { recursive: true })).toEqual(before);
    expect(() => requireBuiltPackages([path.join(tree, 'shared', 'one')])).not.toThrow();
  });
});

describe('an unpacked wxCode Kit', () => {
  it('loads every script with no node_modules and no module-not-found error', async () => {
    const manifest = readEditionManifest(path.join(SOURCE, 'editions', 'wxcode.json'));
    // The rewritten files, as the archives hold them; wxcode-kit-archives.test.mjs checks that they do.
    const { files: selected } = applyRewrites(selectEditionFiles(await gatherKitFiles(SOURCE), manifest).selected, manifest);
    const kit = path.join(tmp, 'kit');
    for (const { full, rel, text } of selected) {
      fs.mkdirSync(path.dirname(path.join(kit, rel)), { recursive: true });
      fs.writeFileSync(path.join(kit, rel), text ?? fs.readFileSync(full));
    }
    fs.mkdirSync(path.join(tmp, 'home'));
    const guard = path.join(tmp, 'guard.mjs');
    fs.writeFileSync(guard, GUARD);

    const scripts = selected.map((f) => f.rel).filter((rel) => /\.(mjs|cjs|js)$/.test(rel));
    expect(scripts.length).toBeGreaterThan(100);
    const queue = [...scripts];
    const notFound = [];
    await Promise.all(Array.from({ length: os.availableParallelism() }, async () => {
      while (queue.length) {
        const failure = await loadScript(kit, queue.shift(), guard);
        if (failure) notFound.push(failure);
      }
    }));

    // The message names the file whose import failed, which may be one the loaded script imports.
    const importers = new Set(notFound.map(({ rel, message }) => {
      const from = message.match(/imported from (.+)$/m)?.[1];
      return from ? path.relative(kit, from).replaceAll('\\', '/') : rel;
    }));
    const gated = new Set(findPackageImports(selected).findings.map((f) => f.file));
    expect([...importers].sort(), JSON.stringify(notFound, null, 1)).toEqual([...gated].sort());
    if (SOURCE !== REPO) expect(notFound).toEqual([]);
  }, 120_000);
});
