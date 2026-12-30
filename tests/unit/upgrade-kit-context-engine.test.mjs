/**
 * [SCOPE 093 / T050] The upgrade registers the Context Engine hooks after the kit files are in place (FR-015).
 *
 * Drives the REAL installContextEngineHooks() of scripts/upgrade-kit.mjs. As in the other upgrade-kit
 * suites, the shipped script is copied into a throwaway folder with only its trailing `main()` auto-run
 * removed, because `root` is derived from the script's own place. The spawn is injected, so no child
 * process runs and the hook installer of the person running the tests is never touched.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REAL_SCRIPT = path.join(REPO_ROOT, 'scripts', 'upgrade-kit.mjs');

let tmp;
let installer;
let logSpy;
let installContextEngineHooks;

function loggedText() {
  return logSpy.mock.calls.map(call => call.join(' ')).join('\n');
}

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kit093-t050-'));
  installer = path.join(tmp, '_wxAI', 'engine', 'install-hook.mjs');
  fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });

  const src = fs.readFileSync(REAL_SCRIPT, 'utf8');
  const cut = src.indexOf('main().catch');
  expect(cut, 'main() invocation should be present in the shipped script').toBeGreaterThan(0);
  const copy = path.join(tmp, 'scripts', 'kit-under-test.mjs');
  fs.writeFileSync(copy, `${src.slice(0, cut)}\nexport { installContextEngineHooks };\n`);

  ({ installContextEngineHooks } = await import(pathToFileURL(copy).href));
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

function placeInstaller() {
  fs.mkdirSync(path.dirname(installer), { recursive: true });
  fs.writeFileSync(installer, '// installer stub\n');
}

describe('installContextEngineHooks (SCOPE 093 / T050)', () => {
  it('(a) runs the installer with node, the installer path and --root, windowsHide on', () => {
    placeInstaller();
    const spawn = vi.fn(() => ({ status: 0, stdout: 'hooks registered\n', stderr: '' }));

    installContextEngineHooks({ root: tmp, spawn });

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      [installer, '--root', tmp],
      expect.objectContaining({ encoding: 'utf8', windowsHide: true, timeout: 15_000 })
    );
    expect(loggedText()).toContain('hooks registered');
  });

  it('(b) does nothing when the installer file is missing', () => {
    const spawn = vi.fn(() => ({ status: 0, stdout: '', stderr: '' }));

    installContextEngineHooks({ root: tmp, spawn });

    expect(spawn).not.toHaveBeenCalled();
    expect(loggedText()).not.toContain('context engine');
  });

  it('(c) exit code 1 gives one warning, no throw', () => {
    placeInstaller();
    const spawn = vi.fn(() => ({ status: 1, stdout: '', stderr: 'settings file unreadable' }));

    expect(() => installContextEngineHooks({ root: tmp, spawn })).not.toThrow();
    expect(loggedText()).toContain('context engine hooks NOT installed');
    expect(loggedText()).toContain('settings file unreadable');
  });

  it('(c2) a timeout (no status, error set) gives one warning, no throw', () => {
    placeInstaller();
    const spawn = vi.fn(() => ({ status: null, stdout: '', stderr: '', error: new Error('spawnSync ETIMEDOUT') }));

    expect(() => installContextEngineHooks({ root: tmp, spawn })).not.toThrow();
    expect(loggedText()).toContain('context engine hooks NOT installed');
    expect(loggedText()).toContain('ETIMEDOUT');
  });

  it('(d) a spawn that throws is caught, no throw', () => {
    placeInstaller();
    const spawn = vi.fn(() => {
      throw new Error('spawn EACCES');
    });

    expect(() => installContextEngineHooks({ root: tmp, spawn })).not.toThrow();
    expect(loggedText()).toContain('context engine hooks NOT installed');
    expect(loggedText()).toContain('spawn EACCES');
  });

  it('(e) a dry run calls nothing', () => {
    placeInstaller();
    const spawn = vi.fn(() => ({ status: 0, stdout: '', stderr: '' }));

    installContextEngineHooks({ root: tmp, dryRun: true, spawn });

    expect(spawn).not.toHaveBeenCalled();
  });
});
