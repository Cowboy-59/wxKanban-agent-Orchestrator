// The one reader of a project's configured API token (SPEC-143 T042, FR-029, FR-031). Plain Node ESM, no dependencies.
//
// The kit's commands need the token that is already configured for a project: scripts/upgrade-kit.mjs and
// scripts/check-kit-version.mjs to call the server, kit:store-token and the upgrade to hand it to the
// per-machine store the agent-run forwarder reads (token-store.mjs). They all read it here, in one order,
// first one found:
//
//   1. the WXKANBAN_API_TOKEN environment value
//   2. the project's .env file
//   3. the kit block of .wxai/project.json (kit.apiToken)
//   4. the wxkanban server entry of ai-settings.json
//
// The reader returns the token with the name of the place it came from. Nothing here prints or logs a
// token or puts one on a command line. The forwarder itself never uses this file: it reads only the
// machine store (FR-003).

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentRunsSetting, findForRoot, readStore, sameRoot } from './token-store.mjs';

const TOKEN_KEY = 'WXKANBAN_API_TOKEN';

// [SCOPE 143 / T042] BEGIN — read the configured token and project id, with the place each came from (FR-029)
/** A value a person put there: not empty, not the settings template's placeholder, not an unfilled ${VAR}. */
function real(v) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t && t !== 'your_api_key_here' && !t.startsWith('${') ? t : null;
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null; // missing or malformed: nothing is configured there
  }
}

/** The KEY=value lines of an env file, quotes stripped; {} when there is no such file. */
export function readEnvFile(file) {
  const vars = {};
  if (!existsSync(file)) return vars;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    let val = t.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    vars[t.slice(0, eq).trim()] = val;
  }
  return vars;
}

/**
 * { token, source } for the project at `root`; both null when none is configured.
 * `extraEnvFiles` are read right after the project's own env file; only the scripts that call the server
 * pass any (mcp-server's, where older installs kept the token).
 */
export function readConfiguredToken(root, { env = process.env, extraEnvFiles = [] } = {}) {
  const places = [
    [`the ${TOKEN_KEY} environment value`, () => env[TOKEN_KEY]],
    ["the project's .env file", () => readEnvFile(join(root, '.env'))[TOKEN_KEY]],
    ...extraEnvFiles.map((rel) => [rel, () => readEnvFile(join(root, rel))[TOKEN_KEY]]),
    ['.wxai/project.json', () => readJson(join(root, '.wxai', 'project.json'))?.kit?.apiToken],
    ['ai-settings.json', () => readJson(join(root, 'ai-settings.json'))?.mcpServers?.wxkanban?.env?.[TOKEN_KEY]],
  ];
  for (const [source, read] of places) {
    const token = real(read());
    if (token) return { token, source };
  }
  return { token: null, source: null };
}

/** The project's id, or null: the kit's project file, then the kit settings, then the project's env file. */
export function readConfiguredProjectId(root) {
  const settings = readJson(join(root, '.wxai', 'project.json'));
  return real(readJson(join(root, '.wxkanban-project.json'))?.projectId)
    ?? real(settings?.kit?.projectId)
    ?? real(settings?.projectId)
    ?? real(readEnvFile(join(root, '.env')).WXKANBAN_PROJECT_ID);
}
// [SCOPE 143 / T042] END

// [SCOPE 143 / T042] BEGIN — hand the configured token to the machine store and say what happened in one line (FR-029, FR-031)
export const NOT_SENT_LINE = 'agent runs: not sent for this project';
const STORED = 'agent runs: project token stored on this machine';
const notStored = (reason) => ({ outcome: 'not-stored', line: `agent runs: token NOT stored: ${reason}` });

/**
 * Store the project's configured token for this folder. Writes the machine store and nothing else.
 * `replace: false` (the upgrade) leaves any stored token as it is, also one stored for this project under
 * another folder; `replace: true` (kit:store-token) is a person asking for the configured one.
 * Never throws; the line never holds a token.
 * @returns {{outcome: 'stored'|'already'|'off'|'not-stored', line: string}}
 */
export function storeConfiguredToken({ root, env = process.env, replace = false }) {
  try {
    const setting = agentRunsSetting(root);
    if (setting === 'off') return { outcome: 'off', line: NOT_SENT_LINE };
    if (setting === 'unreadable') return notStored('.wxai/project.json is not valid JSON, so the project\'s send setting is unknown; repair the file');

    const projectid = readConfiguredProjectId(root);
    if (!replace) {
      const here = findForRoot(root);
      if (here && (!projectid || here.projectid === projectid)) return { outcome: 'already', line: `${STORED} (already there, left as it is)` };
      if (here) return notStored(`this folder already has a token for project ${here.projectid}; run kit:store-token to replace it`);
      const elsewhere = projectid ? readStore().projects[projectid] : null;
      if (elsewhere?.token && !(elsewhere.root && sameRoot(elsewhere.root, root))) {
        return notStored(`this project's token is stored for ${elsewhere.root ?? 'no folder'}; run kit:store-token to move it to this folder`);
      }
    }

    const { token, source } = readConfiguredToken(root, { env });
    if (!token) return notStored('no project token is configured; run kit:configure --token-stdin to give one');
    if (!projectid) return notStored('no project id in .wxkanban-project.json or .wxai/project.json; run kit:configure --token-stdin --project-id <project id>');

    // The token goes to the child on standard input, never in its arguments.
    const store = join(dirname(fileURLToPath(import.meta.url)), 'token-store.mjs');
    const saved = spawnSync(process.execPath, [store, '--save', '--project', projectid, '--root', resolve(root)], {
      input: token, encoding: 'utf8', windowsHide: true, timeout: 15_000,
    });
    if (saved.status === 0) return { outcome: 'stored', line: `${STORED} (read from ${source})` };
    const why = (saved.stderr || saved.error?.message || 'unknown error').trim().replace(/^Agent-run token not stored: /, '');
    return notStored(`${why} (read from ${source})`);
  } catch (e) {
    return notStored(e instanceof Error ? e.message : 'unknown error');
  }
}
// [SCOPE 143 / T042] END
