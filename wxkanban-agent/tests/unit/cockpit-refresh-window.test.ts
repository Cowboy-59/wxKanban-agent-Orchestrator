// Spec 042 / T021, revised by SPEC-167 FR-003 — the refresh signal must be INVISIBLE.
//
// Field report (feedback e8849e53): on Windows an empty console window opened on
// top of the editor, once per dbpush/implement. The refresh used to spawn a console
// program (`code --open-url vscode://...`). SPEC-167 replaced that ping with a signal
// file, .wxai/cockpit-refresh, which the extension watches. Nothing is spawned now, so
// no console window can appear. The probe/install spawnSync sites still hide their
// windows; those are pinned at the bottom of this file.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, existsSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const spawnMock = vi.fn();
const spawnSyncMock = vi.fn();

vi.mock('child_process', () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
  spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
}));

const realPlatform = process.platform;
function setPlatform(platform: string): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

let projectDir = '';

beforeEach(() => {
  spawnMock.mockReset();
  spawnSyncMock.mockReset();
  spawnSyncMock.mockReturnValue({ error: undefined, status: 0, stdout: '' }); // `code --version` probe
  delete process.env.WXKANBAN_NO_COCKPIT_REFRESH;
  delete process.env.WXKANBAN_CODE_BIN;
  projectDir = mkdtempSync(join(tmpdir(), 'wx-cockpit-refresh-'));
  vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
  vi.resetModules();
});

afterEach(() => {
  setPlatform(realPlatform);
  vi.restoreAllMocks();
  rmSync(projectDir, { recursive: true, force: true });
});

async function load() {
  return await import('../../core/orchestrator/cockpit-refresh');
}

describe('emitCockpitRefresh signal file (SPEC-167 FR-003)', () => {
  it('creates .wxai/cockpit-refresh when it does not exist', async () => {
    const { emitCockpitRefresh } = await load();
    emitCockpitRefresh();

    const file = join(projectDir, '.wxai', 'cockpit-refresh');
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, 'utf8')).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('touches an existing signal file so its mtime moves forward', async () => {
    const { emitCockpitRefresh } = await load();
    const file = join(projectDir, '.wxai', 'cockpit-refresh');
    emitCockpitRefresh();
    const old = new Date('2001-01-01T00:00:00Z');
    utimesSync(file, old, old);

    emitCockpitRefresh();
    expect(statSync(file).mtimeMs).toBeGreaterThan(old.getTime());
  });

  it('spawns no editor process on any platform', async () => {
    for (const platform of ['win32', 'linux', 'darwin']) {
      setPlatform(platform);
      const { emitCockpitRefresh } = await load();
      emitCockpitRefresh();
    }
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('does nothing at all when WXKANBAN_NO_COCKPIT_REFRESH is set', async () => {
    process.env.WXKANBAN_NO_COCKPIT_REFRESH = '1';
    const { emitCockpitRefresh } = await load();
    emitCockpitRefresh();

    expect(existsSync(join(projectDir, '.wxai', 'cockpit-refresh'))).toBe(false);
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe('cockpit probe/install spawnSync options', () => {
  it('hides the window on every Windows spawnSync site', async () => {
    setPlatform('win32');
    // Report the cockpit as absent so the install path runs too.
    spawnSyncMock.mockImplementation((...args: unknown[]) => {
      const line = String(args[0]) + JSON.stringify(args[1] ?? '');
      if (line.includes('--list-extensions')) return { error: undefined, status: 0, stdout: 'acme.other\n' };
      return { error: undefined, status: 0, stdout: '' };
    });
    const { ensureCockpitUpToDate } = await load();
    ensureCockpitUpToDate();

    expect(spawnSyncMock.mock.calls.length).toBeGreaterThan(0);
    for (const call of spawnSyncMock.mock.calls) {
      const opts = call[call.length - 1] as Record<string, unknown>;
      expect(opts.windowsHide).toBe(true);
    }
  });
});
