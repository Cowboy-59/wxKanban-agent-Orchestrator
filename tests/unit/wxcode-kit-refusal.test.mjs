/**
 * [SCOPE 176 / T003] The original kit's three update scripts refuse a wxCode Kit folder (FR-010).
 *
 * Runs the REAL scripts as child processes, copied into a throwaway consumer folder (each finds its
 * project from its own place or the working folder). wxKanban and the hosted MCP are a stand-in
 * HTTP server on 127.0.0.1 that only records what it is asked for, the home folder is a throwaway
 * one, and the token is fake.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPTS = ['upgrade-kit.mjs', 'init.mjs', 'check-kit-version.mjs'];
const PROJECT_ID = '00000000-0000-7000-8000-000000000176';
const FAKE_TOKEN = 'wxk_test_0123456789abcdefTAIL';
const SETTINGS = /^(WXKANBAN_|WXAI_|MCP_)/;

let server;
let serverUrl;
let requests;
let base;
let consumer;
let home;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    requests.push(req.url);
    res.statusCode = 404;
    res.end('stand-in');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  serverUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

// [SCOPE 176 / T003] BEGIN — write one file into the throwaway consumer
function write(rel, content) {
  const abs = path.join(consumer, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}
// [SCOPE 176 / T003] END

beforeEach(() => {
  requests = [];
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'kit176-'));
  consumer = path.join(base, 'consumer');
  home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });
  for (const name of [...SCRIPTS, 'install-cockpit-extension.mjs']) {
    write(`scripts/${name}`, fs.readFileSync(path.join(REPO_ROOT, 'scripts', name)));
  }
  // Things each script would stop, delete or rewrite if it got that far.
  write('.mcp-server.pid', '999999999');
  write('.orchestrator-gateway.pid', '999999999');
  write('mcp-server/index.js', '// legacy\n');
  write('_wxAI/commands/wxConversionFromPDF.md', 'stale\n');
  // Present, so init.mjs never runs a package install.
  write('node_modules/tsx/dist/cli.mjs', '');
});

afterEach(() => {
  try {
    fs.rmSync(base, { recursive: true, force: true });
  } catch {
    /* Windows can hold a handle briefly; a leaked temp dir must not fail a run */
  }
});

// [SCOPE 176 / T003] BEGIN — write the folder marker
function writeMarker(extra) {
  write(
    '.wxkanban-project.json',
    JSON.stringify({ projectId: PROJECT_ID, kitVersion: '1.0.0', ...extra }, null, 2) + '\n'
  );
}
// [SCOPE 176 / T003] END

// [SCOPE 176 / T003] BEGIN — every file and folder under the consumer, with each file's bytes
function snapshot(dir = consumer, acc = {}) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    const rel = path.relative(consumer, abs);
    if (entry.isDirectory()) {
      acc[`${rel}/`] = true;
      snapshot(abs, acc);
    } else {
      acc[rel] = fs.readFileSync(abs).toString('base64');
    }
  }
  return acc;
}
// [SCOPE 176 / T003] END

// [SCOPE 176 / T003] BEGIN — run one script; `token` false leaves the child with no wxKanban token
function run(script, { token = true } = {}) {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !SETTINGS.test(k))),
    HOME: home,
    USERPROFILE: home,
    WXAI_HOME: home,
    WXKANBAN_NO_COCKPIT_INSTALL: '1',
    WXKANBAN_API_URL: serverUrl,
    WXKANBAN_MCP_BASE_URL: serverUrl,
  };
  if (token) {
    env.WXKANBAN_API_TOKEN = FAKE_TOKEN;
    env.WXKANBAN_PROJECT_ID = PROJECT_ID;
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(consumer, 'scripts', script)], {
      cwd: consumer,
      env,
      timeout: 30_000,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr, output: stdout + stderr }));
  });
}
// [SCOPE 176 / T003] END

describe.each(SCRIPTS)('%s in a wxCode Kit folder (SPEC-176 FR-010)', (script) => {
  it('exits non-zero with one line naming the wxCode Kit and wxcode, and changes nothing', async () => {
    writeMarker({ kitEdition: 'wxcode' });
    const before = snapshot();

    const r = await run(script);

    expect(r.status).not.toBe(0);
    const lines = r.output.split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('wxCode Kit');
    expect(lines[0]).toContain('from wxcode');
    expect(r.output).not.toContain(FAKE_TOKEN);
    expect(snapshot()).toEqual(before);
    expect(requests).toEqual([]);
  });
});

describe.each([
  ['no kitEdition key', {}],
  ['another kitEdition value', { kitEdition: 'original' }],
])('a folder with %s behaves as before (SPEC-176 FR-010)', (_label, extra) => {
  beforeEach(() => writeMarker(extra));

  it('upgrade-kit.mjs goes on to its own token check', async () => {
    const r = await run('upgrade-kit.mjs', { token: false });
    expect(r.output).toContain('WXKANBAN_API_TOKEN not found');
    expect(r.output).not.toContain('wxCode Kit');
  });

  it('init.mjs goes on to its cleanup and configuration check', async () => {
    const r = await run('init.mjs', { token: false });
    expect(r.output).toContain('kit is not configured');
    expect(r.output).not.toContain('wxCode Kit');
    expect(fs.existsSync(path.join(consumer, '_wxAI', 'commands', 'wxConversionFromPDF.md'))).toBe(false);
  });

  it('check-kit-version.mjs asks for the latest version and exits 0', async () => {
    const r = await run('check-kit-version.mjs');
    expect(r.status).toBe(0);
    expect(r.output).not.toContain('wxCode Kit');
    expect(requests).toEqual([`/api/projects/${PROJECT_ID}/kit/latest-version`]);
  });
});

describe('a marker that cannot be parsed does not count as wxcode (SPEC-176 FR-010)', () => {
  beforeEach(() => write('.wxkanban-project.json', '{ "kitEdition": "wxcode",'));

  it('upgrade-kit.mjs reports the invalid JSON as before', async () => {
    const r = await run('upgrade-kit.mjs');
    expect(r.status).toBe(1);
    expect(r.output).toContain('is not valid JSON');
    expect(r.output).not.toContain('wxCode Kit');
  });

  it('init.mjs goes on as before', async () => {
    const r = await run('init.mjs', { token: false });
    expect(r.output).toContain('kit is not configured');
    expect(r.output).not.toContain('wxCode Kit');
  });

  it('check-kit-version.mjs warns, skips and exits 0 as before', async () => {
    const r = await run('check-kit-version.mjs');
    expect(r.status).toBe(0);
    expect(r.output).toContain('is not valid JSON');
    expect(r.output).not.toContain('wxCode Kit');
  });
});
