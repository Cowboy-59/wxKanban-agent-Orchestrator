/**
 * `wxkanban-agent kit:store-token` (SPEC-143 T042, FR-031): hand the project's already configured token to
 * this machine's agent-run store. For a machine where the kit works and only the store is empty. It writes
 * no config file and installs no hook; nothing it prints holds a token.
 *
 * The work is done by the project's `_wxAI/routing/configured-token.mjs` (plain ESM, node built-ins only),
 * the one reader of the configured token, which the upgrade script runs too.
 *
 * Exit codes:
 *   0 — stored, or the project's agent runs are switched off
 *   1 — not stored; the one line says why
 */
import { existsSync } from "fs";
import { join } from "path";
import { pathToFileURL } from "url";

// [SCOPE 143 / T042] BEGIN — load the project's configured-token reader
export type EsmImport = (specifier: string) => Promise<unknown>;

export interface StoreTokenOutcome {
  outcome: "stored" | "already" | "off" | "not-stored";
  line: string;
}

export interface ConfiguredTokenReader {
  readConfiguredToken(root: string, options?: { env?: NodeJS.ProcessEnv }): { token: string | null; source: string | null };
  readConfiguredProjectId(root: string): string | null;
  storeConfiguredToken(options: { root: string; env?: NodeJS.ProcessEnv; replace?: boolean }): StoreTokenOutcome;
}

/** Where the shared reader lives, relative to the project root. */
export const CONFIGURED_TOKEN_REL = "_wxAI/routing/configured-token.mjs";

// A real `import()` that the CommonJS bundle does not rewrite into `require()`.
const functionImport = new Function("specifier", "return import(specifier);") as EsmImport;

/** The reader of the project at `projectRoot`, or null when its kit has none (an older kit). */
export async function loadConfiguredTokenReader(
  projectRoot: string,
  importEsm: EsmImport = functionImport,
): Promise<ConfiguredTokenReader | null> {
  const file = join(projectRoot, ...CONFIGURED_TOKEN_REL.split("/"));
  if (!existsSync(file)) return null;
  return (await importEsm(pathToFileURL(file).href)) as ConfiguredTokenReader;
}
// [SCOPE 143 / T042] END

// [SCOPE 143 / T042] BEGIN — handleKitStoreTokenCommand: store the configured token on this machine (FR-031)
export interface KitStoreTokenArgs {
  projectRoot?: string;
  /** Where the environment value is read from; the CLI passes the values from before it loaded any env file. */
  env?: NodeJS.ProcessEnv;
  importEsm?: EsmImport;
}

export interface KitStoreTokenResult {
  exitCode: 0 | 1;
  message: string;
}

export async function handleKitStoreTokenCommand(args: KitStoreTokenArgs = {}): Promise<KitStoreTokenResult> {
  const projectRoot = args.projectRoot ?? process.cwd();
  try {
    const reader = await loadConfiguredTokenReader(projectRoot, args.importEsm);
    if (!reader) {
      return { exitCode: 1, message: `agent runs: token NOT stored: ${CONFIGURED_TOKEN_REL} not found in ${projectRoot}; run this in the project folder, or update the kit` };
    }
    const { outcome, line } = reader.storeConfiguredToken({ root: projectRoot, env: args.env ?? process.env, replace: true });
    return { exitCode: outcome === "not-stored" ? 1 : 0, message: line };
  } catch (err) {
    return { exitCode: 1, message: `agent runs: token NOT stored: ${(err as Error).message}` };
  }
}
// [SCOPE 143 / T042] END
