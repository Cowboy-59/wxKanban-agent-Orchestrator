// SPEC-143 T042, T043: run the real command line entry in a throwaway project (see kit-upgrade-sandbox.ts).

import { spawnSync } from "child_process";
import { join, resolve } from "path";
import type { UpgradeSandbox } from "./kit-upgrade-sandbox";

const REPO_ROOT = resolve(__dirname, "..", "..", "..");

// [SCOPE 143 / T042] BEGIN — run wxkanban-agent from source, in the sandbox project (FR-031)
/** The sandbox child environment holds no token; `input` is the child's standard input (a pipe, not a terminal). */
export function runCli(box: UpgradeSandbox, args: string[], input = ""): { status: number | null; output: string } {
  const r = spawnSync(
    process.execPath,
    [join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs"), join(REPO_ROOT, "wxkanban-agent", "apps", "command-gateway", "src", "cli.ts"), ...args],
    { cwd: box.root, env: box.env(), encoding: "utf-8", input, timeout: 30_000 },
  );
  return { status: r.status, output: `${r.stdout}${r.stderr}` };
}
// [SCOPE 143 / T042] END
