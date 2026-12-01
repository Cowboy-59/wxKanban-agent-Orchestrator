// Prints which search the Ask Gate uses and the state of the Project Reference index, its
// semantic backend (SPEC-162 FR-014, SCOPE-142 Amendment C; the OpenViking service is retired).
//
//   node _wxAI/askgate/service/status.mjs [--root <dir>] [--json]
//
// Reads files only: no network call, no index write. Exit 0 when the reference index is usable,
// 1 when the gate uses file search. File search is not an error for the gate: it is the fallback.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { mainRepoRootOf } from "../gate.mjs";
import { loadRefLib, REF_LEDGER_PATH } from "../ref-backend.mjs";

// [SCOPE 162 / T016] BEGIN — Ask Gate index status (replaces 142/T016)
/**
 * { search, mode, ledgerEntries, vectors, vectorSource, reason }:
 *   search  'reference index' | 'file search'
 *   mode    'hybrid' | 'keyword-only: <reason>' | '' (file search)
 * `lib` is loadRefLib()'s result (tests inject one); `source` overrides the project's vector source.
 */
export async function checkStatus({ root = process.cwd(), lib, source } = {}) {
  const main = mainRepoRootOf(root);
  const ref = lib === undefined ? await loadRefLib() : lib;
  if (!ref) return { search: "file search", mode: "", ledgerEntries: 0, vectors: 0, vectorSource: "", reason: "reference library not installed (_wxAI/ref)" };
  const path = join(main, REF_LEDGER_PATH);
  let ledgerEntries = 0;
  try {
    ledgerEntries = existsSync(path) ? ref.chunkLedger(readFileSync(path, "utf8")).length : 0;
  } catch {
    ledgerEntries = 0;
  }
  const src = source ?? ref.vectorSource(main);
  let vectors = 0;
  try {
    vectors = src?.model ? ref.loadVectorMap(main, { model: src.model }).size : 0;
  } catch {
    vectors = 0;
  }
  let mode = "hybrid";
  if (!src?.enabled) mode = `keyword-only: ${src?.reason || "vectors off"}`;
  else if (!vectors) mode = "keyword-only: no vectors yet";
  return { search: "reference index", mode, ledgerEntries, vectors, vectorSource: src?.kind ?? "", reason: "" };
}

/** The lines status.mjs prints. */
export function formatStatus(s) {
  if (s.search !== "reference index") return `ask gate search: file search (${s.reason})\n`;
  return [
    `ask gate search: reference index (${s.mode})`,
    `  ledger entries indexed: ${s.ledgerEntries}`,
    `  vectors cached: ${s.vectors}${s.vectorSource ? ` (source ${s.vectorSource})` : ""}`,
    "",
  ].join("\n");
}

async function runCli(argv) {
  let root = process.cwd();
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--root") root = resolve(argv[++i] ?? ".");
    else if (argv[i] === "--json") json = true;
  }
  const s = await checkStatus({ root });
  process.stdout.write(json ? `${JSON.stringify(s, null, 2)}\n` : formatStatus(s));
  return s.search === "reference index" ? 0 : 1;
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("_wxAI/askgate/service/status.mjs")) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exit(code);
  });
}
// [SCOPE 162 / T016] END
