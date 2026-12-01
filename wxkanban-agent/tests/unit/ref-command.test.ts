// [SCOPE 162 / T012] BEGIN — `wxkanban-agent ref`: registered cross-cutting, listed in help, runs the project library (SPEC-162 FR-011)
import { describe, it, expect, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

import { describeCommands, getCommandScoping, listCommands } from "../../core/policy/adapters/cli-adapter";
import { handleRefCommand, REF_CLI_REL } from "../../core/orchestrator/command-handlers/ref";

const REPO_ROOT = resolve(__dirname, "..", "..", "..");
const temps: string[] = [];
afterAll(() => {
	for (const d of temps) rmSync(d, { recursive: true, force: true });
});

describe("ref is a registered cross-cutting command", () => {
	it("is classified cross-cutting and listed for --help", () => {
		expect(getCommandScoping("ref")).toBe("cross-cutting");
		expect(listCommands()).toContain("ref");
		expect(JSON.stringify(describeCommands())).toContain("ref");
	});
});

// The vitest VM has no dynamic-import hook for `new Function` code, so these tests load the real
// module with the test file's own import(); the built CLI proof runs the default loader.
const nativeImport = (spec: string): Promise<unknown> => import(spec);

describe("handleRefCommand", () => {
	it("runs the project's _wxAI/ref library: --help exits 0 with the usage", async () => {
		const r = await handleRefCommand(["--help"], { projectRoot: REPO_ROOT, importEsm: nativeImport });
		expect(r.exit).toBe(0);
		expect(r.text).toContain("wxkanban-agent ref --drift");
	});

	it("passes a usage error's exit code through", async () => {
		const r = await handleRefCommand(["--nope"], { projectRoot: REPO_ROOT, importEsm: nativeImport });
		expect(r.exit).toBe(2);
		expect(r.text).toContain("unknown option --nope");
	});

	it("a project without _wxAI/ref gets exit 1 and a plain message", async () => {
		const root = mkdtempSync(join(tmpdir(), "ref-cmd-"));
		temps.push(root);
		const r = await handleRefCommand(["x"], { projectRoot: root });
		expect(r.exit).toBe(1);
		expect(r.text).toContain("update the kit");
	});

	it("loads the module through the injected import with a file URL", async () => {
		const root = mkdtempSync(join(tmpdir(), "ref-cmd-"));
		temps.push(root);
		mkdirSync(join(root, "_wxAI", "ref", "lib"), { recursive: true });
		writeFileSync(join(root, REF_CLI_REL), "export {};\n");
		const seen: string[] = [];
		const r = await handleRefCommand(["q"], {
			projectRoot: root,
			importEsm: async (spec: string) => {
				seen.push(spec);
				return { runRef: async (_root: string, argv: string[]) => ({ exit: 3, text: argv.join(" ") }) };
			},
		});
		expect(seen[0].startsWith("file:")).toBe(true);
		expect(r).toEqual({ exit: 3, text: "q" });
	});
});
// [SCOPE 162 / T012] END
