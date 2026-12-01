#!/usr/bin/env node
// Register the Project Reference stdio MCP server with Claude Code (SCOPE-162 / SPEC-162 FR-012).
//
// The kit install (scripts/init.mjs) runs this after it writes the hosted `wxkanban` entry:
//
//   node _wxAI/ref/install-mcp.mjs [--root <project dir>]
//
// It adds or refreshes one entry, `wxkanban-ref`, in `.mcp.json` at the project root:
//
//   { "type": "stdio", "command": "node", "args": ["_wxAI/ref/mcp-server.mjs"] }
//
// Merge-safe: every other key and every other server entry is kept as it is, and the file is
// written only when the entry changes. Idempotent. The file is already gitignored by init.mjs
// because the hosted entry carries the project token; this script never reads or prints it.
// Plain .mjs, node built-ins only.

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { atomicWriteFile } from './lib/atomic.mjs'; // [SCOPE 162 / T021] safe .mcp.json write

// [SCOPE 162 / T013] BEGIN — The .mcp.json entry for the ref server
export const REF_MCP_NAME = 'wxkanban-ref';

/** The stdio entry Claude Code starts from the project folder. */
export function refMcpEntry() {
  return { type: 'stdio', command: 'node', args: ['_wxAI/ref/mcp-server.mjs'] };
}

function sameEntry(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}
// [SCOPE 162 / T013] END

// [SCOPE 162 / T013] BEGIN — Add or refresh the entry in .mcp.json
// MODIFIED-BY: [SCOPE 162 / T021] — atomicWriteFile: unique temp name, retried rename, copy fallback
/**
 * Make `.mcp.json` at `root` carry the `wxkanban-ref` entry.
 * Returns { status: 'added' | 'updated' | 'unchanged' | 'skipped', file, reason? }.
 * `skipped` means the project has no `_wxAI/ref/mcp-server.mjs`, or `.mcp.json` does not parse
 * (it is then left alone: init.mjs owns rewriting a broken file).
 */
export function registerRefMcp(root) {
  const file = join(root, '.mcp.json');
  if (!existsSync(join(root, '_wxAI', 'ref', 'mcp-server.mjs'))) return { status: 'skipped', file, reason: 'no _wxAI/ref/mcp-server.mjs' };
  let doc = {};
  if (existsSync(file)) {
    try {
      doc = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return { status: 'skipped', file, reason: '.mcp.json does not parse' };
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { status: 'skipped', file, reason: '.mcp.json is not an object' };
  }
  const servers = doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers) ? { ...doc.mcpServers } : {};
  const entry = refMcpEntry();
  const prev = servers[REF_MCP_NAME];
  if (sameEntry(prev, entry)) return { status: 'unchanged', file };
  servers[REF_MCP_NAME] = entry;
  const next = { ...doc, mcpServers: servers };
  // A temp file of its own and a rename that survives a briefly locked .mcp.json on Windows.
  atomicWriteFile(file, `${JSON.stringify(next, null, 2)}\n`);
  return { status: prev ? 'updated' : 'added', file };
}
// [SCOPE 162 / T013] END

// [SCOPE 162 / T013] BEGIN — Run as a program from the project root
const invoked = process.argv[1] ? resolve(process.argv[1]) : '';
if (invoked && invoked.toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase()) {
  const at = process.argv.indexOf('--root');
  const r = registerRefMcp(at >= 0 && process.argv[at + 1] ? resolve(process.argv[at + 1]) : process.cwd());
  if (r.status === 'added' || r.status === 'updated') {
    process.stdout.write(`[init] registered Project Reference MCP (${REF_MCP_NAME}) -> .mcp.json\n`);
    process.stdout.write(`[init]   Restart Claude Code, then approve "${REF_MCP_NAME}" via /mcp.\n`);
  } else if (r.status === 'unchanged') {
    process.stdout.write(`[init] Project Reference MCP already registered (.mcp.json)\n`);
  } else {
    process.stdout.write(`[init] Project Reference MCP registration skipped (${r.reason})\n`);
  }
}
// [SCOPE 162 / T013] END
