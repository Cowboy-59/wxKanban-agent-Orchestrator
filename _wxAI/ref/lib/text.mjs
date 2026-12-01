// Project Reference text indexer (SCOPE-162 / SPEC-162 FR-001, FR-005).
//
// Turns the project's own documents into doc entries for the reference index:
//
//   specs/Project-Scope/*.md            scopes
//   specs/<NNN-name>/spec|plan|tasks.md  specs
//   docs/brainstorms/*.md                brainstorm records (each numbered record row is its own entry)
//   decisions/ledger.yaml                the decision ledger (one entry per ledger ID)
//   _wxAI/rules/*.md                     rules
//   docs/**/*.md                         every other doc
//
// Markdown is chunked by heading. A chunk longer than the per-item cap is split at paragraph
// boundaries so no item is ever too big to embed. Every entry carries a citation: `path:line`,
// a ledger ID (`D-0240`) or a brainstorm row (`docs/brainstorms/x.md row 6`).
//
// Plain .mjs with no dependency: the kit ships without node_modules.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { contentHash, makeDocEntry } from './store.mjs';

// [SCOPE 162 / T003] BEGIN — Doc sets and the per-item size cap
/** Largest chunk text in bytes: the per-item cap of the embed tool (spec-time ruling 2: 8 KB). */
export const MAX_CHUNK_BYTES = 8 * 1024;

export const LEDGER_PATH = 'decisions/ledger.yaml';
export const BRAINSTORM_DIR = 'docs/brainstorms/';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.history']);
const SPEC_FILES = new Set(['spec.md', 'plan.md', 'tasks.md']);
// [SCOPE 162 / T003] END

// [SCOPE 162 / T003] BEGIN — List the documents to index
function mdFilesIn(root, rel, { recursive }) {
  const out = [];
  let names;
  try {
    names = readdirSync(join(root, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of names) {
    const p = `${rel}/${d.name}`;
    if (d.isDirectory()) {
      if (recursive && !SKIP_DIRS.has(d.name)) out.push(...mdFilesIn(root, p, { recursive }));
    } else if (d.isFile() && d.name.toLowerCase().endsWith('.md')) {
      out.push(p);
    }
  }
  return out;
}

/** Every document the reference indexes, repo-relative with forward slashes, sorted, no duplicates. */
export function listDocFiles(root) {
  const files = new Set();
  for (const f of mdFilesIn(root, 'specs/Project-Scope', { recursive: false })) files.add(f);
  let specDirs = [];
  try {
    specDirs = readdirSync(join(root, 'specs'), { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== 'Project-Scope');
  } catch {
    /* no specs folder */
  }
  for (const d of specDirs) {
    for (const name of SPEC_FILES) {
      const p = `specs/${d.name}/${name}`;
      try {
        if (statSync(join(root, p)).isFile()) files.add(p);
      } catch {
        /* this spec has no such file */
      }
    }
  }
  for (const f of mdFilesIn(root, 'docs', { recursive: true })) files.add(f);
  for (const f of mdFilesIn(root, '_wxAI/rules', { recursive: false })) files.add(f);
  try {
    if (statSync(join(root, LEDGER_PATH)).isFile()) files.add(LEDGER_PATH);
  } catch {
    /* no ledger */
  }
  return [...files].sort();
}
// [SCOPE 162 / T003] END

// [SCOPE 162 / T003] BEGIN — Split an oversize chunk at paragraph boundaries
/**
 * Split `lines` (starting at file line `startLine`) into parts of at most `max` bytes each,
 * breaking at blank lines where possible and between lines otherwise. Returns [{ line, text }].
 */
export function splitToCap(lines, startLine, max = MAX_CHUNK_BYTES) {
  const parts = [];
  let buf = [];
  let bufStart = startLine;
  let bytes = 0;
  const flush = () => {
    const text = buf.join('\n').trim();
    if (text) parts.push({ line: bufStart, text });
    buf = [];
    bytes = 0;
  };
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const lineNo = startLine + i;
    // A single line larger than the cap is cut into pieces of the cap.
    while (Buffer.byteLength(line, 'utf8') > max) {
      flush();
      let cut = max;
      while (Buffer.byteLength(line.slice(0, cut), 'utf8') > max) cut--;
      parts.push({ line: lineNo, text: line.slice(0, cut) });
      line = line.slice(cut);
    }
    const size = Buffer.byteLength(line, 'utf8') + 1;
    if (bytes + size > max) {
      // Prefer to break at the last blank line in the buffer.
      const blank = buf.map((l) => l.trim() === '').lastIndexOf(true);
      if (blank > 0) {
        const keep = buf.slice(blank + 1);
        const keepStart = bufStart + blank + 1;
        buf = buf.slice(0, blank);
        flush();
        buf = keep;
        bufStart = keepStart;
        bytes = Buffer.byteLength(keep.join('\n'), 'utf8') + 1;
      } else {
        flush();
      }
    }
    if (!buf.length) bufStart = lineNo;
    buf.push(line);
    bytes += size;
  }
  flush();
  return parts;
}
// [SCOPE 162 / T003] END

// [SCOPE 162 / T003] BEGIN — Brainstorm record rows
const ROW_RE = /^\|\s*(\d+[a-z]?)\s*\|/;
const SEPARATOR_RE = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

function cells(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

/** The header cells of the table a row belongs to: the line above the `|---|` separator. */
function tableHeader(lines, rowIndex) {
  for (let i = rowIndex - 1; i > 0; i--) {
    if (!lines[i].trim().startsWith('|')) return null;
    if (SEPARATOR_RE.test(lines[i].trim())) return cells(lines[i - 1]);
  }
  return null;
}

/** "Col: value; Col: value" for one numbered row, using the table header when there is one. */
function rowText(lines, i) {
  const values = cells(lines[i]);
  const header = tableHeader(lines, i);
  if (!header) return values.join(' | ');
  return values.map((v, k) => (header[k] ? `${header[k]}: ${v}` : v)).join(' | ');
}
// [SCOPE 162 / T003] END

// [SCOPE 162 / T003] BEGIN — Chunk a Markdown file by heading
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const FENCE_RE = /^\s*(```|~~~)/;

/**
 * Doc entries for one Markdown file: one `section` entry per heading (split to the size cap),
 * and, in a brainstorm record, one `row` entry per numbered record row. A heading inside a
 * fenced code block is not a heading. The section heading is its breadcrumb ("A > B").
 */
export function chunkMarkdown(src, path, { brainstorm = path.startsWith(BRAINSTORM_DIR) } = {}) {
  const lines = String(src).replace(/^﻿/, '').split(/\r?\n/);
  const entries = [];
  const trail = [];
  let section = { heading: '', start: 0, body: [] };
  let inFence = false;

  const close = () => {
    const parts = splitToCap(section.body.map((b) => b.text), section.body[0]?.line ?? section.start + 1);
    // The first part of a headed section cites its heading line; later parts cite where they start.
    parts.forEach((p, k) => {
      const line = k === 0 && section.heading ? section.start + 1 : p.line;
      entries.push(makeDocEntry({ path, line, unit: 'section', heading: section.heading, text: p.text }));
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FENCE_RE.test(line)) inFence = !inFence;
    const h = !inFence && HEADING_RE.exec(line);
    if (h) {
      close();
      const level = h[1].length;
      trail.length = level - 1;
      trail[level - 1] = h[2].trim();
      section = { heading: trail.filter(Boolean).join(' > '), start: i, body: [] };
      continue;
    }
    if (brainstorm && !inFence && ROW_RE.test(line)) {
      const n = ROW_RE.exec(line)[1];
      entries.push(makeDocEntry({ path, line: i + 1, unit: 'row', heading: section.heading, cite: `${path} row ${n}`, text: rowText(lines, i) }));
      continue;
    }
    section.body.push({ line: i + 1, text: line });
  }
  close();
  return entries;
}
// [SCOPE 162 / T003] END

// [SCOPE 162 / T003] BEGIN — Chunk the decision ledger, one entry per ledger ID
const LEDGER_ID_RE = /^-\s+id:\s*(D-\d+)\s*$/;

/**
 * One `ledger` entry per decision: cited by its ID, at the line of its `- id:`. Read line by line
 * rather than through the ledger parser, so one malformed entry never hides the others.
 */
export function chunkLedger(src, path = LEDGER_PATH) {
  const lines = String(src).replace(/^﻿/, '').split(/\r?\n/);
  const entries = [];
  let cur = null;
  const close = () => {
    if (!cur) return;
    const fields = {};
    for (const l of cur.body) {
      const m = /^\s+([A-Za-z_]+):\s*(.*)$/.exec(l);
      if (m) fields[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
    }
    const heading = fields.question ? `${cur.id} ${fields.question}` : cur.id;
    const text = cur.body.map((l) => l.trim()).filter(Boolean).join('\n');
    entries.push(makeDocEntry({ path, line: cur.line, endLine: cur.line + cur.body.length, unit: 'ledger', heading, cite: cur.id, text }));
    cur = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const m = LEDGER_ID_RE.exec(lines[i]);
    if (m) {
      close();
      cur = { id: m[1], line: i + 1, body: [] };
    } else if (cur && /^\s+\S/.test(lines[i])) {
      cur.body.push(lines[i]);
    } else if (cur && lines[i].trim() && !lines[i].trim().startsWith('#')) {
      close();
    }
  }
  close();
  return entries;
}
// [SCOPE 162 / T003] END

// [SCOPE 162 / T003] BEGIN — Index one document and the whole doc set
/** Doc entries for one file's text, by its path. */
export function chunkDoc(src, path) {
  return path === LEDGER_PATH ? chunkLedger(src, path) : chunkMarkdown(src, path);
}

/** The index record for one document: { m, s, h, source: 'doc', entries }. null when unreadable. */
export function indexDocFile(root, path) {
  let st;
  let src;
  try {
    st = statSync(join(root, path));
    src = readFileSync(join(root, path), 'utf8');
  } catch {
    return null;
  }
  return { m: st.mtimeMs, s: st.size, h: contentHash(src), source: 'doc', entries: chunkDoc(src, path) };
}

/**
 * Index records for every document. A file whose mtime and size match its `previous` record is
 * reused without being read. Returns { files: { path: record }, stats: { files, reused, indexed } }.
 */
export function indexDocs(root, { files = listDocFiles(root), previous = {} } = {}) {
  const out = {};
  let reused = 0;
  let indexed = 0;
  for (const path of files) {
    const prev = previous[path];
    if (prev?.source === 'doc') {
      try {
        const st = statSync(join(root, path));
        if (st.mtimeMs === prev.m && st.size === prev.s) {
          out[path] = prev;
          reused++;
          continue;
        }
      } catch {
        continue;
      }
    }
    const rec = indexDocFile(root, path);
    if (!rec) continue;
    out[path] = rec;
    indexed++;
  }
  return { files: out, stats: { files: files.length, reused, indexed } };
}
// [SCOPE 162 / T003] END
