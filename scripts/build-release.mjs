#!/usr/bin/env node
/**
 * build-release.mjs — Package the orchestrator kit for GitHub release.
 *
 * Produces eight artifacts in releases/<version>/, all of them or none:
 *   kit.tar.gz                 Unix install archive
 *   kit.tar.gz.sha256          SHA-256 sidecar (consumed by upgrade-kit.mjs)
 *   kit.zip                    Windows install archive
 *   kit.zip.sha256             SHA-256 sidecar
 *   kit-wxcode.tar.gz, kit-wxcode.zip, and a .sha256 of each: the wxCode Kit
 *
 * Per-project files and customizable templates are excluded so archives
 * can be safely extracted over an existing install (spec 019 R15 AC2).
 *
 * Usage:
 *   node scripts/build-release.mjs                   # uses package.json version
 *   node scripts/build-release.mjs --version v0.1.2  # explicit tag
 *   node scripts/build-release.mjs --dry-run         # run every gate and show what would be staged; it
 *                                                    # builds nothing, so shared/<pkg>/dist must be there
 *   node scripts/build-release.mjs --source <dir>    # build another tree (package.json, editions/ and
 *                                                    # releases/ are then those of that tree)
 *   node scripts/build-release.mjs --manifest <file> # another edition manifest for the wxCode Kit
 *
 * What the wxCode Kit holds is set by editions/wxcode.json, never by a list in this file (SPEC-176 FR-002).
 */

import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import {
  createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, promises as fsp, readFileSync, realpathSync, rmSync, statSync,
  writeFileSync,
} from 'node:fs';
import { isBuiltin } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here  = path.dirname(fileURLToPath(import.meta.url));
const root  = path.resolve(here, '..');

// ─── Colours ─────────────────────────────────────────────────────────────────
const c = {
  reset: '\x1b[0m', bold: '\x1b[1m',
  cyan: '\x1b[36m', green: '\x1b[32m',
  yellow: '\x1b[33m', red: '\x1b[31m',
  magenta: '\x1b[35m', dim: '\x1b[2m',
};
const col = (color, text) => `${color}${text}${c.reset}`;
function log(tag, color, msg) {
  console.log(`${col(color, `[${tag}]`)} ${msg}`);
}

// ─── Args ─────────────────────────────────────────────────────────────────────
// [SCOPE 176 / T001] BEGIN — build options, read when the build runs and not when a test imports this file
export function parseBuildOptions(args) {
  const pathOption = (name) => {
    const at = args.indexOf(name);
    if (at === -1) return null;
    const value = args[at + 1];
    if (!value || value.startsWith('--')) throw new Error(`${name} needs a path`);
    return path.resolve(value);
  };
  const sourceRoot = pathOption('--source') ?? root;
  const manifestPath = pathOption('--manifest') ?? path.join(sourceRoot, 'editions', 'wxcode.json');

  const vIdx = args.indexOf('--version');
  let version = vIdx !== -1 ? args[vIdx + 1] : null;
  if (!version) version = `v${JSON.parse(readFileSync(path.join(sourceRoot, 'package.json'), 'utf8')).version}`;
  if (!version.startsWith('v')) version = `v${version}`;

  return { dryRun: args.includes('--dry-run'), sourceRoot, manifestPath, version };
}
// [SCOPE 176 / T001] END

// ─── What goes into the kit archive ──────────────────────────────────────────
// These dirs/files are copied relative to the project root.
// `.claude` is included so kit-shipped Claude Code skills (wxICA, diagnose,
// code-review, …) reach consumers. Top-level .claude/ files like
// settings.json / settings.local.json / mcp.json are kept out via
// EXCLUDE_BASENAMES + EXCLUDE_CLAUDE_TOPLEVEL below.
// Spec 029 / v1.2.8 hotfix — `shared/` is included so wxkanban-agent's
// `@wxkanban/preflight` file: dependency resolves on consumer machines
// after extract. Without this, dbpush crashes on a freshly upgraded kit
// with "Cannot find module '@wxkanban/preflight'".
// `mcp-server` is deliberately ABSENT: the MCP runs only on wxKanban-operated
// infrastructure (spec 019 Decision #1 + spec 028), the orchestrator repo has no
// mcp-server/ to pack, and check-no-pg-in-kit.sh FAILS the build if one ever
// appears. Listing it made a real omission (shared/) hard to tell apart from an
// intentional one during the v1.7.32 diagnosis — see field report 9cd91ed8.
const KIT_INCLUDE_DIRS  = ['bin', 'wxkanban-agent', '_wxAI', 'scripts', '.vscode', '.claude', 'shared'];
// SPEC-058 Amendment B / FR-010 — the wxAIGit launchers ship at project root so
// the Cockpit's scope check-out can create the branch. Backing scripts live under
// scripts/wxaigit/ (scripts/ is already in KIT_INCLUDE_DIRS).
// SCOPE-121 Amendment A / T016 — `tsconfig.wxdbanalyze.json` is named by the packed
// `typecheck:dbanalyze` script and by the shipped wxDBAnalyze skill, but was in neither this
// allowlist nor sync-to-orchestrator's KIT_FILES, so every consumer's run died with TS5058
// (ticket 192e08c1). BOTH allowlists must carry it — sync copies it into this repo, this list
// packs it. The integrity gate below is what turned an invisible omission into a build failure.
// [SCOPE 162 / T018] THIRD-PARTY-NOTICES.md carries the Graphify NOTICE (SPEC-162 FR-017);
// sync's KIT_FILES copies it here and this list packs it.
// [SCOPE 058 / T030] The FR-007 scope check-out/check-in git hooks ship BY NAME — never the whole
// `.husky/`, whose pre-push auto-bumps wxKanban's own version. Their helper and the `.git/hooks`
// shim installer (scripts/install-scope-hooks.mjs, run by init.mjs) ride in scripts/.
const KIT_INCLUDE_FILES = ['package.json', 'package-lock.json', 'wxAIGit', 'wxAIGit.cmd', 'README_MAC_OS.md', 'tsconfig.wxdbanalyze.json', 'THIRD-PARTY-NOTICES.md', '.husky/post-checkout', '.husky/post-merge'];

// Files at exactly .claude/<name> (top-level of .claude/) that must never be
// packed — they hold per-machine state, not kit content.
const EXCLUDE_CLAUDE_TOPLEVEL = new Set([
  'settings.json',
  'settings.local.json',
  'mcp.json',
]);

// Never include these anywhere in the tree (matched against basename).
const EXCLUDE_BASENAMES = new Set([
  'node_modules',
  '.git',
  'dist',
  'logs',
  'releases',
  'resources',
  'settings.local.json',
  'PHASE1_SUMMARY.md',
]);

// Never include these root-level entries (per-project + template files).
const EXCLUDE_ROOT_FILES = new Set([
  '.wxkanban-project.json',
  'ai-settings.json',
  '.env',
  '.env.local',
  'CLAUDE.md',
  'AI.md',
  'ProjectOverview.md',
  'README.md',
  'TODO.md',
  'project-kit.md',
  'wxkanban-agent-orchestrator-draft.md',
  'PHASE1_SUMMARY.md',
]);

// Never include files matching these glob-like suffixes/patterns.
const EXCLUDE_SUFFIXES = [
  '.pid',
  '.log',
  '.output',
  '.backup',
  'decrypted-url.txt',
  '.draft.md',
  'npm-debug.log',
  'verify-output.txt',
  'verify-output2.txt',
];

function shouldExclude(relPath /* relative to root, forward slashes */) {
  const parts = relPath.split('/');
  const basename = parts[parts.length - 1];

  // Top-level entry in exclude list
  if (parts.length === 1 && EXCLUDE_ROOT_FILES.has(basename)) return true;

  // [SCOPE 121 / T023] Claude Code agent worktrees are full repository checkouts; never pack
  // them, whatever the sync or git left on disk (FR-018 — v1.7.102 shipped 4381 such files).
  if (parts[0] === '.claude' && parts[1] === 'worktrees') return true;

  // [SCOPE 162 / T002] The Project Reference index is per-developer local state; never pack it,
  // at any depth, whatever the sync left on disk (SPEC-162 FR-001).
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i] === '.wxai' && parts[i + 1] === 'ref-index') return true;
  }

  // .claude/<name> top-level (files only, skill subdirs are fine)
  if (parts.length === 2 && parts[0] === '.claude' && EXCLUDE_CLAUDE_TOPLEVEL.has(basename)) {
    return true;
  }

  // Spec 029 / v1.2.8 — shared/preflight/dist/ MUST ship in the archive
  // so wxkanban-agent's `@wxkanban/preflight` file: dependency resolves
  // on consumer machines. The generic `dist` basename ban (used to keep
  // wxkanban-agent/dist out) would otherwise drop the pre-built JS.
  if (parts[0] === 'shared' && parts.length >= 2) {
    // Allow everything under shared/, including dist/
    for (const suffix of EXCLUDE_SUFFIXES) {
      if (basename.endsWith(suffix) || basename === suffix) return true;
    }
    // Still drop node_modules and .git inside shared/
    if (basename === 'node_modules' || basename === '.git') return true;
    return false;
  }

  // Banned basenames at any depth
  if (EXCLUDE_BASENAMES.has(basename)) return true;

  // Suffix / pattern exclusions
  for (const suffix of EXCLUDE_SUFFIXES) {
    if (basename.endsWith(suffix) || basename === suffix) return true;
  }

  return false;
}

// ─── Collect files to stage ───────────────────────────────────────────────────
async function collectFiles(srcDir, relBase = '') {
  const result = [];
  const entries = await fsp.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (shouldExclude(rel)) continue;
    const full = path.join(srcDir, entry.name);
    if (entry.isDirectory()) {
      const sub = await collectFiles(full, rel);
      result.push(...sub);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      result.push({ full, rel });
    }
  }
  return result;
}

export async function gatherKitFiles(sourceRoot = root) {
  const files = [];

  for (const dir of KIT_INCLUDE_DIRS) {
    const dirPath = path.join(sourceRoot, dir);
    if (!existsSync(dirPath)) {
      log('skip', c.yellow, `${dir}/ not found — skipping`);
      continue;
    }
    const sub = await collectFiles(dirPath, dir);
    files.push(...sub);
  }

  for (const file of KIT_INCLUDE_FILES) {
    const filePath = path.join(sourceRoot, file);
    if (!existsSync(filePath)) {
      log('skip', c.yellow, `${file} not found — skipping`);
      continue;
    }
    if (!shouldExclude(file)) {
      files.push({ full: filePath, rel: file });
    }
  }

  return files;
}

// ─── The wxCode Kit: the same gathered files, picked by the edition manifest ──
// The manifest (editions/wxcode.json) has these parts. Paths are from the project root, with `/`
// between the parts and none at the end; a path names a file, or a folder with everything in it.
//   keepFolders  folders kept whole, except for what leaveOut names
//   keep         paths kept outside those folders; everything else outside them is left out
//   leaveOut     paths left out, whatever keepFolders and keep say
//   rewrites     wording the wxCode Kit changes: { name, find, replace }. `find` is literal text and may
//                span lines; it is replaced in every kept text file, and only in the wxCode Kit's copy
//   allowances   what a gate lets through: { gate, file, allows, reason }. `gate` is a name in
//                EDITION_GATES, and `allows` is the finding's `what` (an import as written, an extension,
//                a left-out path as written, `npm run <name>`, a `kit:` name)
//   projectFiles optional: { path, reason }, a left-out path that in a page means the project's own file
//   onlyInEdition optional: files only the wxCode Kit holds; the original kit's archives leave them out.
//                Each names one file, never a folder, and keepFolders or keep must keep it
//   limits       { files, bytes }: the most files and unpacked bytes the wxCode Kit may hold

// The skills no kit edition may lose. This is a guard on the manifest, so it cannot live in the
// manifest: an edit that drops a skill there would drop its guard in the same line.
export const PROTECTED_SKILLS = [
  'wxConversion', 'cwConversion', 'vbConversion',
  'wxConversionScope', 'cwConversionScope', 'vbConversionScope',
  'buildscope',
];

// [SCOPE 176 / T001] BEGIN — reads and checks the shape of an edition manifest
// [SCOPE 176 / T005] MODIFIED-BY — an allowance must name its gate, file, what it allows and a reason
// [SCOPE 176 / T006] MODIFIED-BY — checks the rewrites and the project files
// [SCOPE 176 / T020] MODIFIED-BY — checks the files only the wxCode Kit holds
export function readEditionManifest(manifestPath) {
  const fail = (what) => { throw new Error(`edition manifest ${manifestPath}: ${what}`); };

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    fail(`cannot be read (${err.message})`);
  }
  if (manifest === null || typeof manifest !== 'object') fail('is not a JSON object');

  for (const part of ['keepFolders', 'keep', 'leaveOut', 'rewrites', 'allowances']) {
    if (!Array.isArray(manifest[part])) fail(`"${part}" must be a list`);
  }
  for (const part of ['projectFiles', 'onlyInEdition']) {
    if (!Array.isArray(manifest[part] ?? [])) fail(`"${part}" must be a list`);
  }
  for (const part of ['keepFolders', 'keep', 'leaveOut', 'onlyInEdition']) {
    for (const entry of manifest[part] ?? []) {
      const plain = typeof entry === 'string' && !entry.includes('\\')
        && entry.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
      if (!plain) fail(`"${part}" entry ${JSON.stringify(entry)} is not a plain path from the project root`);
    }
  }
  for (const [part, fields] of [
    ['rewrites', ['name', 'find']],
    ['allowances', ['gate', 'file', 'allows', 'reason']],
    ['projectFiles', ['path', 'reason']],
  ]) {
    for (const entry of manifest[part] ?? []) {
      for (const field of fields) {
        if (typeof entry?.[field] !== 'string' || !entry[field].trim()) {
          fail(`"${part}" entry ${JSON.stringify(entry)} has no ${field}`);
        }
      }
    }
  }
  for (const { name, replace } of manifest.rewrites) {
    // An empty text is allowed: it removes what was found.
    if (typeof replace !== 'string') fail(`the rewrite "${name}" has no replace`);
  }
  for (const limit of ['files', 'bytes']) {
    if (!Number.isInteger(manifest.limits?.[limit]) || manifest.limits[limit] <= 0) {
      fail(`"limits.${limit}" must be a whole number above 0`);
    }
  }
  return manifest;
}
// [SCOPE 176 / T001] END

// [SCOPE 176 / T001] BEGIN — true when a path is a manifest entry or lies under it
export function isUnderEntry(rel, entry) {
  return rel === entry || rel.startsWith(`${entry}/`);
}
// [SCOPE 176 / T001] END

// [SCOPE 176 / T001] BEGIN — the protected skills an edition lost, in whole or in part
// A skill's files are its folder or page in a tool's own folders (`<tool>/<skill>/`,
// `<tool>/skills/<skill>/`, `<tool>/commands/<skill>.md`), read from the gathered files and not
// from the manifest, so dropping a whole kept folder is caught too.
export function findLostProtectedSkills(files, selected) {
  const kept = new Set(selected.map((f) => f.rel));
  const lost = [];
  for (const skill of PROTECTED_SKILLS) {
    const home = new RegExp(`^[^/]+/(?:(?:skills/)?${skill}/|commands/${skill}\\.md$)`);
    const own = files.filter((f) => home.test(f.rel));
    const missing = own.filter((f) => !kept.has(f.rel)).map((f) => f.rel);
    if (own.length === 0 || missing.length > 0) lost.push({ skill, missing });
  }
  return lost;
}
// [SCOPE 176 / T001] END

// [SCOPE 176 / T001] BEGIN — picks an edition's files from the gathered kit files
// Pure: it reads no file and throws nothing. `leftOut` has one row per left-out manifest entry, and
// one per topmost path outside the kept ones that holds no selected file. `problems` are sentences
// for the operator; any of them must stop the build.
// [SCOPE 176 / T020] MODIFIED-BY — an `onlyInEdition` path that is no gathered or no selected file is a problem
export function selectEditionFiles(files, manifest) {
  const { keepFolders, keep, leaveOut } = manifest;
  const kept = [...keepFolders, ...keep];
  const selected = files.filter(({ rel }) =>
    kept.some((entry) => isUnderEntry(rel, entry)) && !leaveOut.some((entry) => isUnderEntry(rel, entry)));

  const selectedPaths = new Set();
  for (const { rel } of selected) {
    const parts = rel.split('/');
    for (let i = 1; i <= parts.length; i += 1) selectedPaths.add(parts.slice(0, i).join('/'));
  }

  const rows = new Map();
  for (const file of files) {
    if (selectedPaths.has(file.rel)) continue;
    let entry = leaveOut.find((e) => isUnderEntry(file.rel, e));
    if (!entry) {
      const parts = file.rel.split('/');
      let depth = 1;
      while (selectedPaths.has(parts.slice(0, depth).join('/'))) depth += 1;
      entry = parts.slice(0, depth).join('/');
    }
    if (!rows.has(entry)) rows.set(entry, []);
    rows.get(entry).push(file);
  }

  const problems = [];
  for (const part of ['keepFolders', 'keep', 'leaveOut']) {
    for (const entry of manifest[part]) {
      if (!files.some((f) => isUnderEntry(f.rel, entry))) {
        problems.push(`"${part}" entry ${entry} matches no file in the source tree`);
      }
    }
  }
  for (const entry of manifest.onlyInEdition ?? []) {
    if (!files.some((f) => f.rel === entry)) {
      problems.push(`"onlyInEdition" entry ${entry} matches no file in the source tree`);
    } else if (!selected.some((f) => f.rel === entry)) {
      problems.push(`"onlyInEdition" entry ${entry} is not among the wxCode Kit's files, so no kit would hold it`);
    }
  }
  for (const { skill, missing } of findLostProtectedSkills(files, selected)) {
    problems.push(missing.length
      ? `protected skill ${skill} must stay in every kit edition, and ${missing.length} of its files are left out (first: ${missing[0]})`
      : `protected skill ${skill} must stay in every kit edition, and the source tree has no file of it`);
  }

  return { selected, leftOut: [...rows].map(([entry, own]) => ({ entry, files: own })), problems };
}
// [SCOPE 176 / T001] END

// [SCOPE 176 / T020] BEGIN — the original kit's files: everything gathered, except what only the wxCode Kit holds
export function withoutEditionOnlyFiles(files, manifest) {
  const own = new Set(manifest.onlyInEdition ?? []);
  return files.filter((f) => !own.has(f.rel));
}
// [SCOPE 176 / T020] END

// [SCOPE 176 / T006] BEGIN — applies the manifest's rewrites to the wxCode Kit's copy of its files
// Returns new entries and changes no file and no entry it was given, so the original kit packs the
// source. A rewritten entry carries its new content as `text`; whatever packs, measures or checks the
// wxCode Kit must take `text` when it is there and the file on disk when it is not. Rules run in the
// manifest's order. `problems` are sentences for the operator, one per rule that matched nothing.
export function applyRewrites(selected, manifest) {
  const unused = new Set(manifest.rewrites);
  const files = manifest.rewrites.length === 0 ? selected : selected.map((file) => {
    const bytes = readFileSync(file.full);
    // Decoding anything else would change bytes no rule names.
    if (!isUtf8(bytes)) return file;
    const source = bytes.toString('utf8');
    let text = source;
    for (const rule of manifest.rewrites) {
      const parts = text.split(rule.find);
      if (parts.length === 1) continue;
      unused.delete(rule);
      text = parts.join(rule.replace);
    }
    return text === source ? file : { ...file, text };
  });
  return { files, problems: [...unused].map((rule) => `the rewrite "${rule.name}" matches nothing in any kept file`) };
}
// [SCOPE 176 / T006] END

// [SCOPE 176 / T006] BEGIN — a kit file's text as its archive will hold it
export function readKitText(file) {
  return file.text ?? readFileSync(file.full, 'utf8');
}
// [SCOPE 176 / T006] END

// [SCOPE 176 / T001] BEGIN — file count and unpacked bytes of a file list
// [SCOPE 176 / T006] MODIFIED-BY — a rewritten file counts with its new size
export function measureFiles(files) {
  const sizeOf = (f) => (f.text === undefined ? statSync(f.full).size : Buffer.byteLength(f.text));
  return { files: files.length, bytes: files.reduce((sum, f) => sum + sizeOf(f), 0) };
}
// [SCOPE 176 / T001] END

// ─── The wxCode Kit's gates ───────────────────────────────────────────────────
// A gate is { name, title, find }. `find(selected, manifest, leftOut)` returns { checked, findings }:
// how many files it read, and one finding { file, what, message } per failure, with a `line` where
// there is one. A finding with no `what` cannot be allowed. `selected` holds the rewritten files, so a gate reads a file with readKitText and never
// from disk; `leftOut` has selectEditionFiles' rows. To add a gate, add it to EDITION_GATES; allowances,
// the report and the stop are the same for all.

// [SCOPE 176 / T005] BEGIN — what each script loads, read by Node's own parser; runs in a child process
// Sample source held as text must not count as an import, so no pattern decides alone. Static imports
// are what V8 found when it compiled the module, without running it. A `require` or `import()` call
// is found by pattern and then proven: with a `#` put before it the file no longer compiles when it is
// code, and still does when it stands in a string, a template, a comment or a regular expression.
function parseScripts(require) {
  const vm = require('node:vm');
  const CALL = /(?<![\w$])(?<!(?<!\.\.)\.)(require|import)(?:\s|\/\*[^]*?\*\/)*\((?:\s|\/\*[^]*?\*\/)*(['"`])([^'"`\n$]+)\2/g;

  const asModule = (code) => {
    const compiled = new vm.SourceTextModule(code);
    return compiled.moduleRequests?.map((request) => request.specifier) ?? [...compiled.dependencySpecifiers];
  };
  const asCommonJs = (code) => {
    vm.compileFunction(code.replace(/^#!/, '//'), ['exports', 'require', 'module', '__filename', '__dirname']);
    return [];
  };
  const compile = (rel, code) => {
    if (rel.endsWith('.mjs')) return asModule(code);
    if (rel.endsWith('.cjs')) return asCommonJs(code);
    try {
      return asModule(code);
    } catch (asModuleError) {
      try { return asCommonJs(code); } catch { throw asModuleError; }
    }
  };

  const read = ({ rel, code }) => {
    let imports;
    try {
      imports = compile(rel, code);
    } catch (err) {
      return { rel, error: err.message, loads: [] };
    }
    const loads = [...new Set(imports)].map((specifier) => ({ kind: 'import', specifier }));
    for (const call of code.matchAll(CALL)) {
      let isCode = false;
      try { compile(rel, `${code.slice(0, call.index)}# ${code.slice(call.index)}`); } catch { isCode = true; }
      if (isCode) loads.push({ kind: call[1] === 'require' ? 'require' : 'dynamic import', specifier: call[3] });
    }
    return { rel, loads };
  };

  const scripts = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  process.stdout.write(JSON.stringify(scripts.map(read)));
}
// [SCOPE 176 / T005] END

// [SCOPE 176 / T005] BEGIN — gate: every kept script loads only Node built-ins and kept files
// A dynamic import of a package passes: that is how a script uses an optional one. A dynamic import of
// a relative path does not, because a file the kit itself should hold is never optional.
// [SCOPE 176 / T006] MODIFIED-BY — reads the rewritten text
export function findPackageImports(selected) {
  const scripts = selected.filter((f) => /\.(?:mjs|cjs|js)$/.test(f.rel));
  const run = spawnSync(process.execPath,
    ['--experimental-vm-modules', '--no-warnings', '-e', `(${parseScripts})(require)`],
    {
      input: JSON.stringify(scripts.map((f) => ({ rel: f.rel, code: readKitText(f) }))),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60_000,
      windowsHide: true,
    });
  if (run.status !== 0) throw new Error(`the kept scripts could not be parsed: ${run.error?.message ?? run.stderr}`);

  const kept = new Set(selected.map((f) => f.rel));
  const findings = [];
  for (const { rel, error, loads } of JSON.parse(run.stdout)) {
    if (error) findings.push({ file: rel, what: 'syntax', message: `Node cannot parse it (${error})` });
    for (const { kind, specifier } of loads) {
      if (/^\.{1,2}(?:\/|$)/.test(specifier)) {
        const target = path.posix.join(path.posix.dirname(rel), specifier.replace(/[?#].*$/, ''));
        // Only `require` tries other endings; an import names the exact file.
        const endings = kind === 'require' ? ['', '.js', '.json', '/index.js'] : [''];
        if (!endings.some((ending) => kept.has(`${target}${ending}`))) {
          findings.push({ file: rel, what: specifier, message: `${kind} of "${specifier}", and the wxCode Kit does not hold ${target}` });
        }
      } else if (kind !== 'dynamic import' && !isBuiltin(specifier)) {
        findings.push({ file: rel, what: specifier, message: `${kind} of "${specifier}", which is not part of Node` });
      }
    }
  }
  return { checked: scripts.length, findings };
}
// [SCOPE 176 / T005] END

// [SCOPE 176 / T005] BEGIN — gate: no kept file is TypeScript (a .d.ts file counts)
export function findTypeScriptFiles(selected) {
  const findings = selected.filter((f) => /\.[cm]?tsx?$/i.test(f.rel)).map((f) => {
    const what = path.posix.extname(f.rel);
    return { file: f.rel, what, message: `a ${what} file, which needs a compiler` };
  });
  return { checked: selected.length, findings };
}
// [SCOPE 176 / T005] END

// [SCOPE 176 / T006] BEGIN — one pattern for everything a page of the wxCode Kit may not name
// All names come from the left-out rows, so a path left out later is looked for with no change here:
//   - each left-out path. A left-out top-level folder is looked for by its files, because its bare name
//     (`bin`) is an ordinary word; the agent's folder is the exception, as it is also the agent's command;
//   - the bare name of a left-out script, when no kept file has that name;
//   - the name of a left-out skill or command page.
// The longest name comes first, so a path is reported and not a shorter name inside it.
function pageNamePattern(selected, leftOut, projectFiles) {
  const AGENT = 'wxkanban-agent';
  const keptNames = new Set(selected.map((f) => path.posix.basename(f.rel)));
  const names = new Set([AGENT]);
  for (const { entry, files } of leftOut) {
    const isFile = files.some((f) => f.rel === entry);
    if (isFile || entry.includes('/')) names.add(entry);
    else if (entry !== AGENT) for (const { rel } of files) names.add(rel);
    const base = path.posix.basename(entry);
    if (isFile && /(?<!\.d)\.(?:[cm]?[jt]s|sh)$/.test(base) && !keptNames.has(base)) names.add(base);
    const called = entry.match(/(?:^|\/)(?:skills\/([^/]+)|commands\/([^/]+)\.md)$/);
    if (called) names.add(called[1] ?? called[2]);
  }
  for (const own of projectFiles) names.delete(own);
  const literal = [...names].sort((a, b) => b.length - a.length).map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  // What follows a folder's name belongs to the path: an allowance names the whole path as written.
  return new RegExp(`(?<![\\w-])(?:${literal.join('|')})(?![\\w-])(?:/[\\w@*-]+(?:\\.[\\w*-]+)*)*`, 'g');
}
// [SCOPE 176 / T006] END

// [SCOPE 176 / T019] BEGIN — the npm script names of every left-out package.json
// Read from the left-out files, so a script added to one later is looked for with no change here.
function leftOutScriptNames(leftOut) {
  const manifests = leftOut.flatMap((row) => row.files).filter((f) => path.posix.basename(f.rel) === 'package.json');
  return new Set(manifests.flatMap((f) => Object.keys(JSON.parse(readFileSync(f.full, 'utf8')).scripts ?? {})));
}
// [SCOPE 176 / T019] END

// [SCOPE 176 / T006] BEGIN — gate: no kept text file names what the wxCode Kit does not hold, or npm install
// [SCOPE 176 / T019] MODIFIED-BY — also finds the npm scripts the wxCode Kit does not hold, and every kit: name
export function findPageProblems(selected, manifest, leftOut = []) {
  const projectFiles = (manifest.projectFiles ?? []).map((own) => own.path);
  const missing = pageNamePattern(selected, leftOut, projectFiles);
  // A wrapped line may carry a comment or quote mark between the two words.
  const install = /(?<![\w-])npm\s+(?:(?:\/\/|[*#>])\s*)?(?:install|i|ci|add)(?![\w-])/gi;
  // `npm run <name>`, with options on either side of `run`, or a `kit:` name by itself. The whole name is
  // taken, so `test:own` is not `test`. A name no left-out package.json has is the project's own script.
  const scriptNames = leftOutScriptNames(leftOut);
  const script = /(?<![\w-])npm\s+(?:(?:\/\/|[*#>])\s*)?(?:(?:--prefix|-C)[\s=]\S+\s+|--?[\w-]+\s+)*run(?:-script)?\s+(?:(?:\/\/|[*#>])\s*)?(?:(?:--prefix|-C)[\s=]\S+\s+|--?[\w-]+\s+)*(\w[\w-]*(?:[:.][\w-]+)*)|(?<![\w:/-])(kit:[a-z][\w-]*(?::[\w-]+)*)/g;

  const findings = [];
  let checked = 0;
  for (const file of selected) {
    const text = readKitText(file);
    if (text.includes('\0')) continue;
    checked += 1;
    const lineAt = (index) => text.slice(0, index).split('\n').length;
    for (const hit of text.matchAll(missing)) {
      findings.push({ file: file.rel, line: lineAt(hit.index), what: hit[0], message: `names ${hit[0]}, which the wxCode Kit does not hold` });
    }
    for (const hit of text.matchAll(install)) {
      findings.push({ file: file.rel, line: lineAt(hit.index), what: 'npm install', message: `says "${hit[0].replace(/\s+/g, ' ')}", and the wxCode Kit needs no npm install` });
    }
    for (const hit of text.matchAll(script)) {
      const name = hit[1] ?? hit[2];
      const ofTheKit = name.startsWith('kit:');
      if (!ofTheKit && !scriptNames.has(name)) continue;
      const what = ofTheKit ? name : `npm run ${name}`;
      findings.push({ file: file.rel, line: lineAt(hit.index), what, message: `names ${what}, a script the wxCode Kit does not hold` });
    }
  }
  for (const own of projectFiles) {
    if (!leftOut.some((row) => row.files.some((f) => f.rel === own))) {
      findings.push({ file: 'the edition manifest', what: own, message: `"projectFiles" names ${own}, which is not a left-out file` });
    }
  }
  return { checked, findings };
}
// [SCOPE 176 / T006] END

// [SCOPE 176 / T020] BEGIN — loads the masker and masks one sample; runs in a child process
// A fresh process, so no earlier copy of the module answers, and `require` gives it Node's own modules only.
function runMasker(require) {
  const { isBuiltin } = require('node:module');
  const { code, sample } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  const own = { exports: {} };
  const load = (id) => {
    if (!isBuiltin(id)) throw new Error(`it loads "${id}", which is not part of Node`);
    return require(id);
  };
  require('node:vm').compileFunction(code, ['exports', 'require', 'module'])(own.exports, load, own);
  process.stdout.write(JSON.stringify(own.exports.redactSecrets(sample).text ?? null));
}
// [SCOPE 176 / T020] END

// [SCOPE 176 / T021] BEGIN — runs the kit's two session scripts in a folder that holds the masker only at _wxAI/remote
// Each script is the text the wxCode Kit gets, written to a temporary folder and run in a child process: the
// room reply's mask step must answer masked text and the session feed must write a masked line. A script
// that still looks for the masker somewhere else fails here, where it would withhold every reply in a wxcode folder.
function findSessionScriptProblems(selected, maskerCode, madeUp) {
  const INBOX = '_wxAI/remote/session-inbox-lib.mjs';
  const FEED = '_wxAI/remote/session-feed-worker.mjs';
  const ONLY_THERE = 'in a folder that holds the masker only at _wxAI/remote/redact.cjs';
  const findings = [];
  const inbox = selected.find((f) => f.rel === INBOX);
  const feed = selected.find((f) => f.rel === FEED);
  for (const [rel, file] of [[INBOX, inbox], [FEED, feed]]) {
    if (!file) findings.push({ file: rel, message: 'it is not among the wxCode Kit\'s files, so its use of the masker cannot be checked' });
  }
  if (!inbox && !feed) return { checked: 0, findings };

  const sample = `before ${madeUp} after`;
  const isMasked = (text) => typeof text === 'string' && text.includes('[redacted]') && !text.includes(madeUp);
  const root = mkdtempSync(path.join(os.tmpdir(), 'wxcode-kit-masker-'));
  try {
    const remote = path.join(root, '_wxAI', 'remote');
    mkdirSync(remote, { recursive: true });
    writeFileSync(path.join(remote, 'redact.cjs'), maskerCode);
    if (inbox) {
      const script = path.join(remote, 'session-inbox-lib.mjs');
      writeFileSync(script, readKitText(inbox));
      const call = 'import(process.argv[1]).then((lib) => process.stdout.write(JSON.stringify(lib.mask(process.argv[2], process.argv[3]) ?? null)))';
      const run = spawnSync(process.execPath, ['--no-warnings', '-e', call, pathToFileURL(script).href, root, sample], {
        encoding: 'utf8', timeout: 60_000, windowsHide: true,
      });
      let reply;
      try { reply = JSON.parse(run.stdout); } catch { /* it wrote no result */ }
      if (run.status !== 0 || !isMasked(reply)) findings.push({ file: INBOX, message: `its mask step answers no masked text ${ONLY_THERE}` });
    }
    if (feed) {
      const script = path.join(remote, 'session-feed-worker.mjs');
      writeFileSync(script, readKitText(feed));
      const transcriptPath = path.join(root, 'transcript.jsonl');
      writeFileSync(transcriptPath, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: sample }] } })}\n`);
      const payload = Buffer.from(JSON.stringify({ root, sessionId: 'gate', transcriptPath })).toString('base64');
      spawnSync(process.execPath, ['--no-warnings', script, payload], { encoding: 'utf8', timeout: 60_000, windowsHide: true });
      let line;
      try { line = JSON.parse(readFileSync(path.join(root, '.wxai', 'session-feed.jsonl'), 'utf8').trim().split('\n').pop()).text; } catch { /* it wrote no line */ }
      if (!isMasked(line)) findings.push({ file: FEED, message: `it writes no masked line ${ONLY_THERE}` });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return { checked: [inbox, feed].filter(Boolean).length, findings };
}
// [SCOPE 176 / T021] END

// [SCOPE 176 / T020] BEGIN — gate: the wxCode Kit holds a masker that is built from this tree's source and works
// [SCOPE 176 / T021] MODIFIED-BY — a masker that works is also run through the kit's two session scripts
// Its name is fixed here and not read from the manifest, and a finding has no `what`, so no manifest edit
// and no allowance can let a missing or broken masker through.
export function findMaskerProblems(selected, manifest, leftOut = []) {
  const MASKER = '_wxAI/remote/redact.cjs';
  const SOURCE = 'wxkanban-agent/apps/remote-bridge/src/redact.ts';
  const masker = selected.find((f) => f.rel === MASKER);
  if (!masker) return { checked: 0, findings: [{ file: MASKER, message: 'the secret masker is not among the wxCode Kit\'s files' }] };

  const findings = [];
  const fail = (message) => findings.push({ file: MASKER, message });
  const code = readKitText(masker);

  const source = leftOut.flatMap((row) => row.files).find((f) => f.rel === SOURCE);
  const recorded = code.match(/^\/\/ source-sha256: ([0-9a-f]{64})$/m)?.[1];
  if (!source) fail(`its source ${SOURCE} is not among the left-out files, so it cannot be compared`);
  else if (!recorded) fail('it has no "// source-sha256:" line');
  else {
    // The same hash on a checkout with CRLF line ends.
    const text = readFileSync(source.full, 'utf8').replace(/\r\n/g, '\n');
    if (crypto.createHash('sha256').update(text, 'utf8').digest('hex') !== recorded) fail(`it was not built from this tree's ${SOURCE}`);
  }

  const madeUp = ['yca', 'made', 'up', 'value'].join('_');
  const run = spawnSync(process.execPath, ['--no-warnings', '-e', `(${runMasker})(require)`], {
    input: JSON.stringify({ code, sample: `before ${madeUp} after` }),
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  let masked;
  try { masked = JSON.parse(run.stdout); } catch { /* it wrote no result */ }
  if (run.status !== 0) {
    fail(`it does not load and run on Node alone (${run.error?.message ?? run.stderr.match(/^\w*Error.*$/m)?.[0] ?? `exit code ${run.status}`})`);
  } else if (typeof masked !== 'string' || !masked.includes('[redacted]') || masked.includes(madeUp)) {
    fail('its redactSecrets does not mask a made-up token');
  } else {
    // Only a masker that works on its own is worth running through the scripts: a broken one fails them too.
    const scripts = findSessionScriptProblems(selected, code, madeUp);
    return { checked: 1 + scripts.checked, findings: [...findings, ...scripts.findings] };
  }
  return { checked: 1, findings };
}
// [SCOPE 176 / T020] END

export const EDITION_GATES = [
  { name: 'node-only', title: 'every script runs on Node alone', find: findPackageImports },
  { name: 'typescript', title: 'no TypeScript file', find: findTypeScriptFiles },
  { name: 'pages', title: 'no page names what the kit does not hold', find: findPageProblems },
  // [SCOPE 176 / T020]
  { name: 'masker', title: 'the secret masker is there, matches its source, works, and the session scripts use it', find: findMaskerProblems },
];

// [SCOPE 176 / T005] BEGIN — runs every gate and applies the allowances; one result per gate, nothing thrown
// An allowance that lets nothing through is a failure of its gate: left in, it would hide a later one.
// [SCOPE 176 / T006] MODIFIED-BY — gives each gate the left-out rows, and prints a finding's line
export function runEditionGates(selected, manifest, gates = EDITION_GATES, leftOut = []) {
  const results = gates.map(({ name, title, find }) => {
    let found;
    try {
      found = find(selected, manifest, leftOut);
    } catch (err) {
      return { name, title, checked: 0, allowed: 0, failures: [`the gate could not run: ${err.message}`] };
    }
    const { checked, findings } = found;
    const own = manifest.allowances.filter((a) => a.gate === name);
    const isAllowed = (finding) => own.some((a) => a.file === finding.file && a.allows === finding.what);
    const refused = findings.filter((finding) => !isAllowed(finding));
    const failures = refused.map(({ file, line, message }) => `${file}${line ? `:${line}` : ''}: ${message}`);
    for (const { file, allows } of own) {
      if (!findings.some((finding) => finding.file === file && finding.what === allows)) {
        failures.push(`the allowance of "${allows}" in ${file} matches nothing`);
      }
    }
    return { name, title, checked, allowed: findings.length - refused.length, failures };
  });

  const unknown = manifest.allowances.filter((a) => !gates.some((gate) => gate.name === a.gate));
  if (unknown.length) {
    results.push({
      name: 'allowances',
      title: 'every allowance names a gate',
      checked: manifest.allowances.length,
      allowed: 0,
      failures: unknown.map((a) => `the allowance for ${a.file} names no gate there is: ${a.gate}`),
    });
  }
  return results;
}
// [SCOPE 176 / T005] END

// [SCOPE 176 / T007] BEGIN — gate: the wxCode Kit is within the manifest's limits
export function checkEditionSize(size, limits) {
  return {
    name: 'size',
    title: `${size.files} of at most ${limits.files} files, ${size.bytes} of at most ${limits.bytes} bytes`,
    checked: size.files,
    allowed: 0,
    failures: ['files', 'bytes'].filter((unit) => size[unit] > limits[unit])
      .map((unit) => `${size[unit]} ${unit}, and the limit is ${limits[unit]}: ${size[unit] - limits[unit]} over`),
  };
}
// [SCOPE 176 / T007] END

// [SCOPE 176 / T005] BEGIN — prints one line per gate and every failure, and only then stops the build
// [SCOPE 176 / T007] MODIFIED-BY — also reports the original kit's gates, which bring their own words
// A gate of the original kit gives `line` and `stop` in place of name, title and counts: its line in the
// report and the sentence that stops the build. `help` says how to repair its failures.
export function reportEditionGates(results) {
  for (const { name, title, checked, allowed, failures, line, help = [] } of results) {
    log('gate', failures.length ? c.red : c.green,
      line ?? `wxCode Kit ${name} — ${title}: ${checked} checked, ${failures.length} failed, ${allowed} allowed`);
    for (const failure of failures) process.stdout.write(`    ${col(c.red, '✗')}  ${failure}\n`);
    for (const text of help) process.stdout.write(`  ${col(c.dim, text)}\n`);
  }
  const failed = results.filter((result) => result.failures.length);
  const stops = failed.filter((result) => result.stop).map((result) => result.stop);
  const edition = failed.filter((result) => !result.stop);
  if (edition.length) {
    const count = edition.reduce((sum, result) => sum + result.failures.length, 0);
    stops.push(`release blocked — the wxCode Kit has ${count} failure(s) in: ${edition.map((r) => r.name).join(', ')}`);
  }
  if (stops.length) throw new Error(stops.join('; '));
}
// [SCOPE 176 / T005] END

// [SCOPE 176 / T001] BEGIN — selects the wxCode Kit, prints what is left out, and stops on a problem
// [SCOPE 176 / T005] MODIFIED-BY — a manifest problem is reported with the results of the gates, in one list
// [SCOPE 176 / T006] MODIFIED-BY — applies the rewrites; returns the rewritten files, which are what to pack
// [SCOPE 176 / T007] MODIFIED-BY — adds the size gate, and reports `kitResults`, the original kit's gates, in the same list
export function stageEdition(files, manifestPath, kitResults = []) {
  let manifest;
  try {
    manifest = readEditionManifest(manifestPath);
  } catch (err) {
    const title = 'the manifest can be read (the other wxCode Kit gates need it and did not run)';
    reportEditionGates([...kitResults, { name: 'manifest', title, checked: 1, allowed: 0, failures: [err.message] }]);
  }
  const { selected, leftOut, problems } = selectEditionFiles(files, manifest);

  log('wxcode', c.cyan, 'Left out of the wxCode Kit:');
  for (const row of leftOut) {
    const size = measureFiles(row.files);
    process.stdout.write(`    ${col(c.dim, '-')}  ${row.entry}  (${size.files} files, ${size.bytes} bytes)\n`);
  }
  const rewritten = applyRewrites(selected, manifest);
  const size = measureFiles(rewritten.files);
  log('wxcode', c.cyan, `${size.files} files staged for the wxCode Kit, ${size.bytes} bytes, ${rewritten.files.filter((f) => f.text !== undefined).length} rewritten`);
  reportEditionGates([
    ...kitResults,
    { name: 'manifest', title: 'the manifest fits the source tree', checked: files.length, allowed: 0, failures: problems },
    { name: 'rewrites', title: 'every rewrite matches a kept file', checked: manifest.rewrites.length, allowed: 0, failures: rewritten.problems },
    ...runEditionGates(rewritten.files, manifest, EDITION_GATES, leftOut),
    checkEditionSize(size, manifest.limits),
  ]);
  return rewritten.files;
}
// [SCOPE 176 / T001] END

// [SCOPE 176 / T005] BEGIN — a dry run installs and compiles nothing, so it needs each shared package built
export function requireBuiltPackages(packageDirs) {
  const unbuilt = packageDirs.filter((dir) => !existsSync(path.join(dir, 'dist'))).map((dir) => `shared/${path.basename(dir)}`);
  if (unbuilt.length) {
    throw new Error(`a dry run does not build shared packages, and these have no dist folder: ${unbuilt.join(', ')}`);
  }
}
// [SCOPE 176 / T005] END

// ─── Integrity gate: every packed script path must exist in the archive ──────
// SCOPE-121 Amendment A / FR-013 (T016). The kit's root package.json is mirrored verbatim from
// wxKanban, but root scripts/ is deliberately NOT mirrored — so the manifest named 11 scripts/*
// paths no archive has ever contained, and `npm run kit:start` has failed with MODULE_NOT_FOUND
// on every consumer since v1.2.7 (field report a01a6b7c). Nothing detected it: the v1.7.32
// incident shows a short archive publishes and SHA-verifies exactly like a complete one, because
// the checksum attests to what was packed, never to what was promised. This gate closes that gap
// by resolving the promise against the pack — it runs on the staged file list, before any archive
// is written, and exits non-zero naming each unresolvable path.
//
// WHICH paths are checked: those rooted in a kit-owned directory (KIT_INCLUDE_DIRS), plus `tsc -p`
// config arguments. Entries like `dev:server` → `src/server/index.ts`, `build:client` →
// `vite.config.ts` and `test:unit` → `tests/unit` are deliberately NOT checked: the archive ships
// zero files under src/ by design, and those entries are templates the CONSUMER's own application
// satisfies. Checking them would fail every build for paths the kit is not responsible for.
// Kit-owned paths are the opposite — if the kit names one, the kit must ship it.
//
// Paths are matched ANYWHERE in the command string, not as a leading token. The field report's own
// regex assumed a leading `scripts/` and so chopped `tsx _wxAI/skills/wxDBAnalyze/scripts/cli.ts`
// down to `scripts/cli.ts`, reporting a present file as missing and inflating the count to 12.
// Matching in place keeps that a non-finding.
function extractKitOwnedPaths(command) {
  const found = new Set();

  // Any kit-owned directory prefix, wherever it appears — after `node `, inside `tsx …`, in a
  // quoted argument, or mid-string. Trailing shell/quote punctuation is trimmed off the match.
  const owned = KIT_INCLUDE_DIRS.map((d) => d.replace(/\./g, '\\.')).join('|');
  const pathRe = new RegExp(`(?:^|[\\s"'=(,;])((?:${owned})/[^\\s"'\`)]+)`, 'g');
  for (const m of command.matchAll(pathRe)) {
    const cleaned = m[1].replace(/[,;:.]+$/, '');
    if (cleaned && !cleaned.includes('*') && !cleaned.includes('?')) found.add(cleaned);
  }

  // `tsc -p <config>` / `--project <config>`. The config lives at the repo root, so the prefix
  // rule above cannot see it — and an unshipped tsconfig fails the script just as hard as an
  // unshipped .mjs would (ticket 192e08c1).
  for (const m of command.matchAll(/(?:^|\s)(?:-p|--project)(?:\s+|=)([^\s"'`]+)/g)) {
    if (m[1]) found.add(m[1]);
  }

  return [...found];
}

function verifyPackagedScriptPaths(files, sourceRoot = root) {
  const pkgPath = path.join(sourceRoot, 'package.json');
  if (!existsSync(pkgPath)) {
    throw new Error('package.json not found at repo root — cannot verify the packed scripts block');
  }
  const scripts = JSON.parse(readFileSync(pkgPath, 'utf8')).scripts ?? {};

  // Resolve against what is actually STAGED, not against the working tree — the exclusion rules
  // above can drop a file that exists on disk, and that is precisely the failure worth catching.
  const stagedFiles = new Set(files.map((f) => f.rel));
  const stagedDirs = new Set();
  for (const { rel } of files) {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i += 1) stagedDirs.add(parts.slice(0, i).join('/'));
  }

  const failures = [];
  for (const [name, command] of Object.entries(scripts)) {
    for (const p of extractKitOwnedPaths(command)) {
      if (!stagedFiles.has(p) && !stagedDirs.has(p)) failures.push({ name, path: p });
    }
  }

  // [SCOPE 176 / T007] Returned, not printed or thrown, so every gate is reported when one fails.
  if (failures.length) {
    return {
      line: col(c.bold, `${failures.length} package.json script path(s) are not in the archive:`),
      failures: failures.map(({ name, path: p }) => `${col(c.bold, name)}  →  ${p}`),
      help: [
        'Fix by shipping the file (KIT_INCLUDE_DIRS / KIT_INCLUDE_FILES, or copy it into',
        'this repo), or by removing the script entry in sync-to-orchestrator.mjs\'s',
        'FORBIDDEN_KIT_SCRIPTS. Editing only this repo\'s package.json will regress on',
        'the next sync, which re-mirrors wxKanban\'s manifest.',
      ],
      stop: 'release blocked — the archive does not contain every script it advertises',
    };
  }

  const checked = Object.values(scripts).reduce((n, cmd) => n + extractKitOwnedPaths(cmd).length, 0);
  return { line: `${checked} kit-owned script path(s) resolve in the staged archive`, failures };
}

// ─── Integrity gate: every spawn in a shipped script must hide its console ────
// On Windows a console program (cmd.exe, powershell.exe, a .cmd shim, or node.exe
// itself) launched from a console-LESS parent — the VS Code task runner — is handed
// a fresh, VISIBLE console window. The folderOpen task runs on every project open,
// so the windows accumulate across a multi-project estate and never close.
//
// This has now regressed three times (feedback e8849e53, 8a2b439a, and again at
// v1.7.53 when setup-gateway.mjs and kit-start.mjs arrived carrying the same
// omission). The existing defence was a comment inside init.mjs, which protects
// exactly one file — that is precisely how two NEW files repeated the bug. A gate
// travels with the archive instead.
//
// Deliberately a count-based heuristic, not an AST: it asks only "does this file
// have at least as many `windowsHide` options as spawn call sites". That is enough
// to catch the real failure mode (a new file that spawns and never mentions it) and
// is cheap enough to never be the reason a release is skipped. A file with a genuine
// exception opts out explicitly with `// windows-hide-exempt: <reason>`, which is
// reviewable — unlike deleting the gate.
// The leading lookbehind excludes member calls — `RE.exec(line)` is a regex match,
// not a process spawn, and without this a lint script full of regexes trips the gate.
// Known trade-off: a namespaced `child_process.exec(...)` is missed. The kit's own
// style is destructured imports (`spawnSync(...)`), which is what this must catch.
const SPAWN_CALL_RE = /(?<![.\w])(?:spawnSync|spawn|execFileSync|execFile|execSync|exec)\s*\(/g;
const WINDOWS_HIDE_RE = /windowsHide\s*:\s*true/g;
// Anchored to the start of a comment line so the marker is a DIRECTIVE, not a
// mention. Unanchored, this file exempted itself simply by documenting the marker
// — and so would any file that merely explains the convention.
const WINDOWS_HIDE_EXEMPT_RE = /^\s*(?:\/\/|#)\s*windows-hide-exempt:/m;

/** Blank out block and line comments, preserving offsets well enough to count. */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function verifyWindowsHide(files) {
  const failures = [];
  let checked = 0;

  for (const { full, rel } of files) {
    if (!rel.startsWith('scripts/')) continue;
    if (!/\.(mjs|js|cjs)$/.test(rel)) continue;

    let src;
    try {
      src = readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    if (WINDOWS_HIDE_EXEMPT_RE.test(src)) continue;

    // Count against CODE only. Comments discussing the pattern — including this
    // file's own — otherwise inflate both sides of the comparison and make the
    // gate lie in whichever direction the prose happens to fall.
    const code = stripComments(src);

    const calls = (code.match(SPAWN_CALL_RE) || []).length;
    if (calls === 0) continue;
    checked++;

    const hides = (code.match(WINDOWS_HIDE_RE) || []).length;
    if (hides < calls) failures.push({ rel, calls, hides });
  }

  // [SCOPE 176 / T007] Returned, not printed or thrown, so every gate is reported when one fails.
  if (failures.length) {
    return {
      line: col(c.bold, `${failures.length} shipped script(s) spawn without windowsHide:`),
      failures: failures.map(({ rel, calls, hides }) => `${col(c.bold, rel)}  —  ${calls} spawn site(s), ${hides} windowsHide`),
      help: [
        'On Windows each un-hidden spawn opens a console window that never closes.',
        'Add `windowsHide: true` to the options object at each site — inherited stdio',
        'still carries the output, and `detached`/`shell` can stay. See init.mjs for the',
        'proven pattern. If a site genuinely cannot hide, add a `// windows-hide-exempt:',
        '<reason>` comment to the file so the exception is recorded rather than silent.',
      ],
      stop: 'release blocked — a shipped script spawns a visible console window on Windows',
    };
  }

  return { line: `${checked} shipped script(s) with spawn sites all hide the console`, failures };
}

// [SCOPE 176 / T007] BEGIN — runs the original kit's gates; one result per gate, nothing thrown
export function runKitGates(files, sourceRoot = root) {
  return [() => verifyPackagedScriptPaths(files, sourceRoot), () => verifyWindowsHide(files)].map((gate) => {
    try {
      return gate();
    } catch (err) {
      return { line: 'a gate of the original kit could not run:', failures: [err.message], stop: err.message };
    }
  });
}
// [SCOPE 176 / T007] END

// ─── SHA-256 of a file ────────────────────────────────────────────────────────
async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

// [SCOPE 058 / T030] SPEC-058 G15 — pack the POSIX launcher, shell scripts and git hooks 0755
// whatever the build host's on-disk mode (git holds wxAIGit and scripts/wxaigit/*.sh as 100644, and
// a release built on Windows has no exec bit at all), or the Cockpit's check-out hits EACCES.
// Every other file keeps its on-disk mode (null = archiver's stats fallback).
export function kitFileMode(rel) { const p = rel.replace(/\\/g, '/'); return p === 'wxAIGit' || p.endsWith('.sh') || p.startsWith('.husky/') ? 0o755 : null; }

// ─── Create the archives ─────────────────────────────────────────────────────
const ARCHIVE_FORMATS = [
  { ending: 'tar.gz', type: 'tar', options: { gzip: true, gzipOptions: { level: 9 } } },
  { ending: 'zip', type: 'zip', options: { zlib: { level: 9 } } },
];
const RELEASE_FILES = ['kit', 'kit-wxcode'].flatMap((edition) =>
  ARCHIVE_FORMATS.flatMap(({ ending }) => [`${edition}.${ending}`, `${edition}.${ending}.sha256`]));

// [SCOPE 176 / T007] BEGIN — writes one archive; a file with a `text` is packed with that text and its own mode
async function writeArchive(arc, files, outPath) {
  const out = createWriteStream(outPath);
  try {
    await new Promise((resolve, reject) => {
      out.on('close', resolve);
      out.on('error', reject);
      arc.on('error', reject);
      // After a warning archiver would finish an archive that lacks a file.
      arc.on('warning', reject);
      arc.pipe(out);
      // Read here and not with arc.file(): a file archiver cannot open ends the process with an error
      // nothing can catch. A null mode means the mode in `stats`.
      for (const { full, rel, text } of files) {
        arc.append(text ?? readFileSync(full), { name: rel, mode: kitFileMode(rel), stats: statSync(full) });
      }
      arc.finalize().catch(reject);
    });
  } catch (err) {
    // Not arc.destroy() or arc.abort(): with entries waiting, both end the process with an error from
    // archiver's inner streams that nothing can catch, and the temporary folder would stay.
    arc.unpipe(out);
    out.destroy();
    throw err;
  }
}
// [SCOPE 176 / T007] END

// [SCOPE 176 / T007] BEGIN — removes the archives and .sha256 files of both editions, and nothing else
async function removeReleaseFiles(outDir) {
  for (const name of RELEASE_FILES) await fsp.rm(path.join(outDir, name), { recursive: true, force: true });
}
// [SCOPE 176 / T007] END

// [SCOPE 176 / T007] BEGIN — writes the 8 release files into outDir, or none of them
// They are made in a temporary folder beside outDir, so moving them is a rename on one file system.
async function writeReleaseFiles(editions, outDir) {
  // Loaded here, so a dry run and a test need no installed package; a missing one stops before any write.
  const { default: archiver } = await import('archiver');
  const releases = path.dirname(outDir);
  await fsp.mkdir(releases, { recursive: true });
  const building = await fsp.mkdtemp(path.join(releases, '.building-'));
  try {
    for (const [edition, files] of Object.entries(editions)) {
      for (const { ending, type, options } of ARCHIVE_FORMATS) {
        const name = `${edition}.${ending}`;
        const archive = path.join(building, name);
        log('pack', c.yellow, `Creating ${name}...`);
        await writeArchive(archiver(type, options), files, archive);
        const sha = await sha256File(archive);
        await fsp.writeFile(`${archive}.sha256`, `${sha}  ${name}\n`, 'utf8');
        log('pack', c.green, `${name}  ${(statSync(archive).size / 1024 / 1024).toFixed(2)} MB  ${sha.slice(0, 12)}...`);
      }
    }
    await fsp.mkdir(outDir, { recursive: true });
    try {
      for (const name of RELEASE_FILES) await fsp.rename(path.join(building, name), path.join(outDir, name));
    } catch (err) {
      await removeReleaseFiles(outDir);
      throw err;
    }
  } finally {
    await fsp.rm(building, { recursive: true, force: true, maxRetries: 3 });
  }
}
// [SCOPE 176 / T007] END

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  const { dryRun, sourceRoot, manifestPath, version } = parseBuildOptions(process.argv.slice(2));

  console.log(`\n${col(c.bold + c.magenta, 'wxKanban Kit — Build Release')}\n`);
  log('version', c.cyan, col(c.bold, version));

  const outDir = path.join(sourceRoot, 'releases', version);

  log('output', c.cyan, `releases/${version}/`);

  // [SCOPE 176 / T007] An earlier build's archives must not be left for a release when this one fails.
  if (!dryRun) await removeReleaseFiles(outDir);

  // ─── Pre-build every shared/* package so its dist/ ships in the archive ───
  // Spec 029 / v1.2.8 — wxkanban-agent's `@wxkanban/preflight` file: dependency
  // resolves to shared/preflight/dist/index.js. Same for `@wxkanban/watermark`
  // → shared/watermark/dist/index.js. Every dist/ is .gitignored AND filtered
  // out by EXCLUDE_BASENAMES-adjacent mirroring, so we build them on demand
  // right before packing.
  //
  // Discovered, not hard-coded: hard-coding `preflight` shipped a kit whose
  // @wxkanban/watermark resolved to a package with no dist/ (field report
  // 9cd91ed8, 2026-07-23). Any shared/<pkg> with a package.json `build` script
  // is now pre-built, so adding a third shared package needs no edit here.
  const sharedRoot = path.join(sourceRoot, 'shared');
  const sharedPkgDirs = existsSync(sharedRoot)
    ? (await fsp.readdir(sharedRoot, { withFileTypes: true }))
        .filter((e) => e.isDirectory() && e.name !== 'node_modules')
        .map((e) => path.join(sharedRoot, e.name))
        .filter((d) => existsSync(path.join(d, 'package.json')))
        .filter((d) => {
          try {
            const pkg = JSON.parse(readFileSync(path.join(d, 'package.json'), 'utf8'));
            return Boolean(pkg.scripts?.build);
          } catch {
            return false;
          }
        })
    : [];

  // [SCOPE 176 / T005] A dry run packs nothing: it reads the dist folders as they are.
  if (dryRun) {
    requireBuiltPackages(sharedPkgDirs);
  } else if (sharedPkgDirs.length) {
    const { execSync } = await import('node:child_process');
    for (const pkgDir of sharedPkgDirs) {
      const name = path.basename(pkgDir);
      log('prebuild', c.yellow, `Building shared/${name}...`);
      // Remove any stale tsbuildinfo that got mirrored from wxKanban; tsc -b
      // treats it as proof the build is current and skips emitting dist/.
      const buildInfo = path.join(pkgDir, 'tsconfig.tsbuildinfo');
      if (existsSync(buildInfo)) await fsp.rm(buildInfo);
      const distDir = path.join(pkgDir, 'dist');
      if (existsSync(distDir)) await fsp.rm(distDir, { recursive: true, force: true });
      if (!existsSync(path.join(pkgDir, 'node_modules'))) {
        execSync('npm install', { cwd: pkgDir, stdio: 'inherit', windowsHide: true });
      }
      execSync('npx tsc -b --force', { cwd: pkgDir, stdio: 'inherit', windowsHide: true });
      if (!existsSync(distDir)) {
        throw new Error(`shared/${name} prebuild produced no dist/ — investigate before packing`);
      }
      log('prebuild', c.green, `shared/${name}/dist ready`);
    }
  }

  // ─── Dev Cockpit — Marketplace-only (SCOPE-086) ───────────────────────────
  // The kit no longer bundles or ships a .vsix. The Dev Cockpit is published to
  // the public VS Code Marketplace (wxperts.wxkanban-dev-cockpit); the kit's
  // ensureCockpitUpToDate installs and updates it from there by extension ID.
  // Nothing to pre-build, pack, or track here.

  // ─── Collect ────────────────────────────────────────────────────────────
  log('scan', c.yellow, 'Scanning kit files...');
  const files = await gatherKitFiles(sourceRoot);
  // [SCOPE 176 / T020] The original kit is the gathered list without the files only the wxCode Kit holds.
  let kitFiles = files;
  try {
    kitFiles = withoutEditionOnlyFiles(files, readEditionManifest(manifestPath));
  } catch { /* stageEdition reads the same manifest, reports this and stops the build */ }
  log('scan', c.green, `${kitFiles.length} files staged`);

  // Gate BEFORE packing, and in --dry-run too — a dry run is how this is checked ahead of a
  // release, so it has to be able to fail.
  // [SCOPE 176 / T001] The wxCode Kit is picked from the gathered list; `files` itself is not changed.
  // [SCOPE 176 / T007] One report for the gates of both editions; a failure of any stops the build here.
  const wxcodeFiles = stageEdition(files, manifestPath, runKitGates(kitFiles, sourceRoot));

  if (dryRun) {
    console.log('');
    for (const { rel } of kitFiles) {
      console.log(`  ${col(c.dim, '+')}  ${rel}`);
    }
    console.log(`\n${col(c.yellow, '  Dry run — no archives created.')}\n`);
    process.exit(0);
  }

  await writeReleaseFiles({ kit: kitFiles, 'kit-wxcode': wxcodeFiles }, outDir);

  // ─── Summary ─────────────────────────────────────────────────────────────
  console.log(`\n${col(c.bold, '  Release artifacts:')}`);
  for (const f of RELEASE_FILES) {
    console.log(`    ${col(c.green, '✓')}  releases/${version}/${f}`);
  }

  console.log(`\n${col(c.bold, '  GitHub release checklist:')}`);
  console.log(`    1. Commit + tag:   ${col(c.cyan, `git tag ${version} && git push origin ${version}`)}`);
  console.log(`    2. Create release: ${col(c.cyan, `gh release create ${version} --title "Kit ${version}" --generate-notes \\`)}`);
  for (const f of RELEASE_FILES) {
    console.log(`       ${col(c.cyan, `  releases/${version}/${f}${f === RELEASE_FILES.at(-1) ? '' : ' \\'}`)}`);
  }
  console.log('');
}

// Runs only when this file is the program, so a test can import it. Both sides are real paths: a
// release started through a link must still build, not end with exit code 0 and no archive.
if (process.argv[1] && existsSync(process.argv[1])
  && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
  main().catch(err => {
    log('error', c.red, err.message);
    process.exit(1);
  });
}
