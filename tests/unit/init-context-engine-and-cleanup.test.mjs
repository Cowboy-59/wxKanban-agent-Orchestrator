/**
 * [SCOPE 093 / T051] init.mjs keeps the raw source unless the kit ships the bundle, and registers the
 * Context Engine hooks (FR-015).
 *
 * Drives the REAL cleanupStaleKitFiles() and installContextEngineHooks() of scripts/init.mjs. The shipped
 * script is copied into a throwaway folder with only its trailing `main()` auto-run removed. init.mjs takes
 * `root` from the working directory, so process.cwd() is pointed at that folder while the copy loads, and
 * `root` is checked before anything is removed. The spawn is injected, so no child process runs.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REAL_SCRIPT = path.join(REPO_ROOT, 'scripts', 'init.mjs');

const SOURCES = [
  'wxkanban-agent/core/a.ts',
  'wxkanban-agent/services/a.ts',
  'wxkanban-agent/workers/a.ts',
  'wxkanban-agent/adapters/a.ts',
  'wxkanban-agent/apps/command-gateway/src/a.ts',
  'wxkanban-agent/dbpush.ts',
];
const BUNDLE = 'wxkanban-agent/dist/cli.cjs';
const RENAMED = '_wxAI/skills/wxConversion-analyst.md';

let tmp;
let installer;
let logSpy;
let cleanupStaleKitFiles;
let installContextEngineHooks;

function place(rel, content = '// stub\n') {
  const abs = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function present(rel) {
  return fs.existsSync(path.join(tmp, rel));
}

function loggedText() {
  return logSpy.mock.calls.map(call => call.join(' ')).join('\n');
}

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kit093-t051-'));
  installer = path.join(tmp, '_wxAI', 'engine', 'install-hook.mjs');

  const src = fs.readFileSync(REAL_SCRIPT, 'utf8');
  const cut = src.indexOf('main().catch');
  expect(cut, 'main() invocation should be present in the shipped script').toBeGreaterThan(0);
  place('scripts/install-cockpit-extension.mjs', 'export function installCockpitExtension() {}\n');
  place(
    'scripts/init-under-test.mjs',
    `${src.slice(0, cut)}\nexport { root, cleanupStaleKitFiles, installContextEngineHooks };\n`
  );

  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(tmp);
  const copy = await import(pathToFileURL(path.join(tmp, 'scripts', 'init-under-test.mjs')).href);
  cwd.mockRestore();
  expect(copy.root).toBe(tmp);
  ({ cleanupStaleKitFiles, installContextEngineHooks } = copy);
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* Windows can hold a handle briefly; a leaked temp dir must not fail a run */
  }
});

describe('cleanupStaleKitFiles (SCOPE 093 / T051)', () => {
  beforeEach(() => {
    for (const rel of [...SOURCES, BUNDLE, RENAMED]) place(rel);
  });

  function expectSourceKept() {
    for (const rel of SOURCES) expect(present(rel), rel).toBe(true);
    expect(present(RENAMED)).toBe(false);
  }

  it('keeps the source when a bundle is on disk but the file list does not name it', () => {
    place('.wxai/kit-manifest.json', JSON.stringify({ files: { 'scripts/init.mjs': 'abc' } }));
    cleanupStaleKitFiles();
    expectSourceKept();
  });

  it('keeps the source when there is no file list', () => {
    cleanupStaleKitFiles();
    expectSourceKept();
  });

  it('keeps the source when the file list is not valid JSON', () => {
    place('.wxai/kit-manifest.json', '{ "files": ');
    expect(() => cleanupStaleKitFiles()).not.toThrow();
    expectSourceKept();
  });

  it('removes the source when the file list names the bundle', () => {
    place('.wxai/kit-manifest.json', JSON.stringify({ files: { [BUNDLE]: 'abc' } }));
    cleanupStaleKitFiles();
    for (const rel of SOURCES) expect(present(rel), rel).toBe(false);
    expect(present(BUNDLE)).toBe(true);
    expect(present(RENAMED)).toBe(false);
  });
});

describe('installContextEngineHooks (SCOPE 093 / T051)', () => {
  it('runs the installer with node, the installer path and --root', () => {
    place('_wxAI/engine/install-hook.mjs');
    const spawn = vi.fn(() => ({ status: 0, stdout: 'hooks registered\n', stderr: '' }));

    installContextEngineHooks({ spawn });

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      [installer, '--root', tmp],
      expect.objectContaining({ windowsHide: true, timeout: 15_000 })
    );
    expect(loggedText()).toContain('hooks registered');
  });

  it('does nothing when the installer file is missing', () => {
    const spawn = vi.fn();

    installContextEngineHooks({ spawn });

    expect(spawn).not.toHaveBeenCalled();
    expect(loggedText()).toBe('');
  });

  it('a non-zero exit prints one line and does not throw', () => {
    place('_wxAI/engine/install-hook.mjs');
    const spawn = vi.fn(() => ({ status: 1, stdout: '', stderr: 'settings file unreadable' }));

    expect(() => installContextEngineHooks({ spawn })).not.toThrow();
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(loggedText()).toContain('not installed (settings file unreadable)');
  });

  it('a spawn that throws prints one line and does not throw', () => {
    place('_wxAI/engine/install-hook.mjs');
    const spawn = vi.fn(() => {
      throw new Error('spawn EACCES');
    });

    expect(() => installContextEngineHooks({ spawn })).not.toThrow();
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(loggedText()).toContain('spawn EACCES');
  });
});
