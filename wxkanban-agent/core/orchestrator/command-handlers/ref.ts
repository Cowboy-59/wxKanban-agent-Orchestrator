// `wxkanban-agent ref` (SCOPE-162 / SPEC-162 FR-011): the Project Reference lookup.
//
// The command itself lives in the project's `_wxAI/ref/lib/cli.mjs` (plain ESM, node built-ins
// only), so the CLI, the `_wxAI/ref/ref.mjs` entry and the stdio MCP tool all run one library.
// This handler only loads that module from the project root and hands it the arguments.
// The gateway bundle is CommonJS, so the ESM module is loaded through a real dynamic import.

import { existsSync } from "fs";
import { join } from "path";
import { pathToFileURL } from "url";

// [SCOPE 162 / T012] BEGIN — ref handler: types and the ESM loader
export interface RefCommandResult {
	exit: number;
	text: string;
}

type RunRef = (root: string, argv: string[]) => Promise<RefCommandResult>;
type EsmImport = (specifier: string) => Promise<unknown>;

/** Where the shared ref command lives, relative to the project root. */
export const REF_CLI_REL = join("_wxAI", "ref", "lib", "cli.mjs");

// A real `import()` that the CommonJS bundle does not rewrite into `require()`.
const functionImport = new Function("specifier", "return import(specifier);") as EsmImport;
// [SCOPE 162 / T012] END

// [SCOPE 162 / T012] BEGIN — handleRefCommand: run the shared ref command for the project
/**
 * Run `ref` with `argv` (the words after `ref`) against the project at `projectRoot`.
 * Exit 1 when the project has no `_wxAI/ref` (an older kit); otherwise the command's own code.
 */
export async function handleRefCommand(
	argv: string[],
	{ projectRoot = process.cwd(), importEsm = functionImport }: { projectRoot?: string; importEsm?: EsmImport } = {},
): Promise<RefCommandResult> {
	const file = join(projectRoot, REF_CLI_REL);
	if (!existsSync(file)) {
		return { exit: 1, text: `ref: ${REF_CLI_REL.replace(/\\/g, "/")} not found in this project; update the kit to get the Project Reference` };
	}
	const mod = (await importEsm(pathToFileURL(file).href)) as { runRef?: RunRef };
	if (typeof mod.runRef !== "function") {
		return { exit: 1, text: `ref: ${REF_CLI_REL.replace(/\\/g, "/")} has no runRef export; update the kit` };
	}
	return mod.runRef(projectRoot, argv);
}
// [SCOPE 162 / T012] END
