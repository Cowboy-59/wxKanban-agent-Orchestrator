#!/usr/bin/env node
// Project Reference local MCP server (SCOPE-162 / SPEC-162 FR-012).
//
// One tool, `ref`, over stdio. JSON-RPC 2.0 written by hand, one message per line, no
// dependency and no node_modules: the kit ships this file as it is. The tool calls the same
// `ref()` (search.mjs) the `wxkanban-agent ref` command calls, so a query gets the same hits
// from both. stdout carries protocol messages only; anything else goes to stderr.
//
// Registered with Claude Code by the kit install (`_wxAI/ref/install-mcp.mjs`, run from
// scripts/init.mjs) as the `wxkanban-ref` stdio server in `.mcp.json`.
//
//   node _wxAI/ref/mcp-server.mjs [--root <project dir>]
//
// The project root is `--root` when given, else the working directory (Claude Code starts a
// project MCP server in the project folder). Size ceiling: 500 lines (spec-time ruling 6).

import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ref } from './lib/search.mjs';

// [SCOPE 162 / T013] BEGIN — Server identity, protocol versions and the ref tool
export const SERVER_NAME = 'wxkanban-ref';
export const SERVER_VERSION = '1.0.0';
/** Protocol revisions this server speaks; the newest is the default. */
export const PROTOCOL_VERSIONS = Object.freeze(['2025-06-18', '2025-03-26', '2024-11-05']);

/** JSON-RPC error codes. */
export const RPC = Object.freeze({ parse: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, internal: -32603 });

export const REF_TOOL = Object.freeze({
  name: 'ref',
  title: 'Project Reference',
  description:
    'Search this project\'s local reference index (code symbols, specs, plans, tasks, scopes, docs, rules, decision ledger) ' +
    'before reading files. Returns cited hits (path:line, ledger ID or brainstorm row), each with a snippet and a ' +
    'Confirmed/Likely label. exit 0 match, 3 ambiguous (narrow the query), 4 no match.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'What to look up: a symbol name, a phrase, a decision or a question.' },
    },
    required: ['query'],
    additionalProperties: false,
  },
});
// [SCOPE 162 / T013] END

// [SCOPE 162 / T013] BEGIN — JSON-RPC message helpers
function result(id, value) {
  return { jsonrpc: '2.0', id, result: value };
}

function failure(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function isRequest(msg) {
  return msg && typeof msg === 'object' && !Array.isArray(msg) && msg.jsonrpc === '2.0' && typeof msg.method === 'string';
}
// [SCOPE 162 / T013] END

// [SCOPE 162 / T013] BEGIN — The ref tool call
/**
 * Run the ref tool. The text content is the CLI's text answer; `structuredContent` is the
 * CLI's `--json` answer, so a client reads the same hits either way.
 */
export async function callRefTool(root, args, { refFn = ref, deps = {} } = {}) {
  const query = typeof args?.query === 'string' ? args.query.trim() : '';
  if (!query) return { content: [{ type: 'text', text: 'ref: no query given' }], isError: true };
  const answer = await refFn(root, query, deps);
  return {
    content: [{ type: 'text', text: answer.text }],
    structuredContent: JSON.parse(answer.json),
    isError: false,
  };
}
// [SCOPE 162 / T013] END

// [SCOPE 162 / T013] BEGIN — Dispatch one JSON-RPC message
/**
 * Handle one parsed message. Returns the response object, or null for a notification
 * (no id) and for a response sent to us. `opts` passes `refFn` and `deps` to the tool.
 */
export async function handleMessage(root, msg, opts = {}) {
  if (!isRequest(msg)) {
    if (msg && typeof msg === 'object' && ('result' in msg || 'error' in msg)) return null;
    return failure(msg?.id, RPC.invalidRequest, 'invalid request');
  }
  const hasId = msg.id !== undefined && msg.id !== null;
  const reply = (value) => (hasId ? result(msg.id, value) : null);
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

  switch (msg.method) {
    case 'initialize': {
      const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions: 'Ask the ref tool before reading or grepping files to find code, decisions and docs in this project.',
      });
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: [REF_TOOL] });
    case 'tools/call': {
      if (params.name !== REF_TOOL.name) return hasId ? failure(msg.id, RPC.invalidParams, `unknown tool: ${String(params.name)}`) : null;
      try {
        return reply(await callRefTool(root, params.arguments ?? {}, opts));
      } catch (err) {
        return reply({ content: [{ type: 'text', text: `ref failed: ${err?.message ?? String(err)}` }], isError: true });
      }
    }
    default:
      return hasId ? failure(msg.id, RPC.methodNotFound, `method not found: ${msg.method}`) : null;
  }
}

/** Parse one line and handle it. A line that is not JSON gets a parse error. */
export async function handleLine(root, line, opts = {}) {
  const text = String(line ?? '').trim();
  if (!text) return null;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return failure(null, RPC.parse, 'parse error');
  }
  return handleMessage(root, msg, opts);
}
// [SCOPE 162 / T013] END

// [SCOPE 162 / T013] BEGIN — Serve over stdio
/**
 * Serve on `input` / `output` (default stdin / stdout). Requests are answered in arrival
 * order: each waits for the one before it, so the index is never refreshed twice at once.
 * Resolves when the input closes.
 */
export function serve(root, { input = process.stdin, output = process.stdout, opts = {} } = {}) {
  const rl = createInterface({ input, crlfDelay: Infinity, terminal: false });
  let chain = Promise.resolve();
  rl.on('line', (line) => {
    chain = chain
      .then(() => handleLine(root, line, opts))
      .then((res) => {
        if (res) output.write(`${JSON.stringify(res)}\n`);
      })
      .catch((err) => {
        process.stderr.write(`[${SERVER_NAME}] ${err?.message ?? String(err)}\n`);
      });
  });
  return new Promise((done) => {
    rl.on('close', () => {
      chain.then(done, done);
    });
  });
}

/** The project root from `--root <dir>`, else the working directory. */
export function rootFromArgs(argv, cwd = process.cwd()) {
  const i = argv.indexOf('--root');
  return i >= 0 && argv[i + 1] ? resolve(argv[i + 1]) : cwd;
}
// [SCOPE 162 / T013] END

// [SCOPE 162 / T013] BEGIN — Run as a program
const invoked = process.argv[1] ? resolve(process.argv[1]) : '';
const self = resolve(fileURLToPath(import.meta.url));
if (invoked && invoked.toLowerCase() === self.toLowerCase()) {
  await serve(rootFromArgs(process.argv.slice(2)));
}
// [SCOPE 162 / T013] END
