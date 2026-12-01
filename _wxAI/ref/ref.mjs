#!/usr/bin/env node
// Project Reference entry for plain `node` (SCOPE-162 / SPEC-162 FR-011).
//
//   node _wxAI/ref/ref.mjs <query> | --rebuild | --health | --drift  [--json]
//   node _wxAI/ref/ref.mjs --refresh <file...>   (the Cockpit, on save) [SCOPE 162 / T019]
//   node _wxAI/ref/ref.mjs --drift --all          (every spec, not only post-baseline) [SCOPE 162 / T025]
//
// The same command as `wxkanban-agent ref`, run from the project root, with no node_modules.
// The Cockpit calls this entry; `wxkanban-agent ref` loads the same lib/cli.mjs.

import { runRef } from './lib/cli.mjs';

// [SCOPE 162 / T012] BEGIN — ref.mjs: run the ref command for the current project
const result = await runRef(process.cwd(), process.argv.slice(2));
if (result.text) process.stdout.write(`${result.text}\n`);
process.exitCode = result.exit;
// [SCOPE 162 / T012] END
