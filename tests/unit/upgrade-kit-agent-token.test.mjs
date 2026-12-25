/**
 * [SCOPE 143 / T044] The upgrade stores the project token agent runs are sent with (SPEC-143 FR-029).
 *
 * Drives the REAL step of scripts/upgrade-kit.mjs in a child process, against a throwaway consumer
 * project and a throwaway home folder: the machine token store of the person running the tests is
 * never read or written, and the child gets no token but the fake one a test hands it.
 *
 * As in upgrade-kit-preservation.test.mjs, the shipped script is copied into the fake consumer with
 * only its trailing `main()` auto-run removed, because `root` is derived from the script's own place.
 *
 * The token reader is the kit's own (_wxAI/routing/). KIT_TEST_ROUTING_DIR points at another copy of
 * that folder, for a run before the kit sync has brought the reader into this repository.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REAL_SCRIPT = path.join(REPO_ROOT, 'scripts', 'upgrade-kit.mjs');
const ROUTING_DIR = process.env.KIT_TEST_ROUTING_DIR || path.join(REPO_ROOT, '_wxAI', 'routing');

const PROJECT_ID = '00000000-0000-7000-8000-000000000143';
const FAKE_TOKEN = 'wxk_test_0123456789abcdefTAIL';
const OTHER_FAKE_TOKEN = 'wxk_test_fedcba9876543210ZZZZ';
const SETTINGS = /^(WXKANBAN_|WXAI_|MCP_)/;

let base;
let consumer;
let home;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'kit143-'));
  consumer = path.join(base, 'consumer');
  home = path.join(base, 'home');
  fs.mkdirSync(path.join(consumer, 'scripts'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const src = fs.readFileSync(REAL_SCRIPT, 'utf8');
  const cut = src.indexOf('main().catch');
  expect(cut, 'main() invocation should be present in the shipped script').toBeGreaterThan(0);
  fs.writeFileSync(
    path.join(consumer, 'scripts', 'kit-under-test.mjs'),
    `${src.slice(0, cut)}\nexport { storeAgentRunToken };\n`
  );
  fs.writeFileSync(
    path.join(consumer, 'scripts', 'run-step.mjs'),
    "import { storeAgentRunToken } from './kit-under-test.mjs';\n" +
      "await storeAgentRunToken({ dryRun: process.argv.includes('--dry-run') });\n"
  );
  fs.writeFileSync(path.join(consumer, '.wxkanban-project.json'), JSON.stringify({ projectId: PROJECT_ID, kitVersion: '9.9.8' }));
});

afterEach(() => {
  try {
    fs.rmSync(base, { recursive: true, force: true });
  } catch {
    /* Windows can hold a handle briefly; a leaked temp dir must not fail a run */
  }
});

function shipReader() {
  fs.cpSync(ROUTING_DIR, path.join(consumer, '_wxAI', 'routing'), { recursive: true });
}

/** Run the step in a child whose home is the throwaway one and whose only token is `token`. */
function runStep({ token, args = [] } = {}) {
  const kept = Object.fromEntries(Object.entries(process.env).filter(([k]) => !SETTINGS.test(k)));
  const env = { ...kept, HOME: home, USERPROFILE: home, WXAI_HOME: home };
  if (token) env.WXKANBAN_API_TOKEN = token;
  const r = spawnSync(process.execPath, [path.join(consumer, 'scripts', 'run-step.mjs'), ...args], {
    cwd: consumer,
    env,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  return { status: r.status, output: `${r.stdout}${r.stderr}` };
}

const storeFile = () => path.join(home, '.wxai', 'agentrun-tokens.json');
const storedToken = () => JSON.parse(fs.readFileSync(storeFile(), 'utf8')).projects?.[PROJECT_ID]?.token;

describe('upgrade-kit: the agent-run token step (SPEC-143 FR-029)', () => {
  it('stores the configured token when the store has none, and prints no token', () => {
    shipReader();
    const r = runStep({ token: FAKE_TOKEN });
    expect(r.status).toBe(0);
    expect(r.output).toContain('agent runs: project token stored on this machine');
    expect(r.output).not.toContain(FAKE_TOKEN);
    expect(storedToken()).toBe(FAKE_TOKEN);
  });

  it('leaves a token that is already stored as it is', () => {
    shipReader();
    runStep({ token: FAKE_TOKEN });
    const r = runStep({ token: OTHER_FAKE_TOKEN });
    expect(r.status).toBe(0);
    expect(r.output).toContain('already there, left as it is');
    expect(storedToken()).toBe(FAKE_TOKEN);
  });

  it('stores nothing and says why when no token is configured', () => {
    shipReader();
    const r = runStep();
    expect(r.status).toBe(0);
    expect(r.output).toContain('agent runs: token NOT stored');
    expect(fs.existsSync(storeFile())).toBe(false);
  });

  it('stores nothing when sending is switched off for the project', () => {
    shipReader();
    fs.mkdirSync(path.join(consumer, '.wxai'), { recursive: true });
    fs.writeFileSync(path.join(consumer, '.wxai', 'project.json'), JSON.stringify({ kit: { agentRuns: false } }));
    const r = runStep({ token: FAKE_TOKEN });
    expect(r.status).toBe(0);
    expect(r.output).toContain('agent runs: not sent for this project');
    expect(fs.existsSync(storeFile())).toBe(false);
  });

  it('does not fail the upgrade when the kit carries no reader', () => {
    const r = runStep({ token: FAKE_TOKEN });
    expect(r.status).toBe(0);
    expect(r.output).toContain('agent runs: token NOT stored: _wxAI/routing/configured-token.mjs could not be loaded');
    expect(r.output).not.toContain(FAKE_TOKEN);
    expect(fs.existsSync(storeFile())).toBe(false);
  });

  it('a dry run names the step and writes nothing', () => {
    shipReader();
    const r = runStep({ token: FAKE_TOKEN, args: ['--dry-run'] });
    expect(r.status).toBe(0);
    expect(r.output).toContain('would be stored');
    expect(fs.existsSync(storeFile())).toBe(false);
  });
});
