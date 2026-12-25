// SPEC-143 T041, T044: run the real scripts/upgrade-kit.mjs against a throwaway consumer project.
// The home folder, the token store and the source kit are temp folders, `npm` is a stub that does
// nothing, and the child gets no token but the one a test puts in `env`. No network, no real project.

import { spawnSync } from "child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { delimiter, dirname, join, resolve } from "path";
import { pathToFileURL } from "url";

const REPO_ROOT = resolve(__dirname, "..", "..", "..");

// [SCOPE 143 / T041] BEGIN — a throwaway consumer project and source kit for the upgrade script (FR-033)
export interface UpgradeSandbox {
  /** The consumer project's folder. */
  root: string;
  /** Stands in for the user's home: the token store is written under it. */
  home: string;
  storeFile: string;
  /** Child environment: this process's own, less every token and address setting. */
  env: (extra?: Record<string, string>) => NodeJS.ProcessEnv;
  upgrade: (extra?: Record<string, string>) => { status: number | null; output: string };
  /** The full arguments of every node process started with `env`, their own children included (T043, T044). */
  processArgs: () => string;
  cleanup: () => void;
}

const SETTINGS = /^(WXKANBAN_|WXAI_|MCP_)/;

export function createUpgradeSandbox(projectId: string): UpgradeSandbox {
  const base = mkdtempSync(join(tmpdir(), "kit-upgrade-"));
  const root = join(base, "consumer");
  const source = join(base, "source");
  const home = join(base, "home");
  const bin = join(base, "bin");
  for (const d of [join(root, "scripts"), join(source, "wxkanban-agent"), join(source, "scripts"), home, bin]) mkdirSync(d, { recursive: true });

  const scripts = ["upgrade-kit.mjs", "install-claude-commands.mjs"];
  for (const s of scripts) {
    cpSync(join(REPO_ROOT, "scripts", s), join(root, "scripts", s));
    cpSync(join(REPO_ROOT, "scripts", s), join(source, "scripts", s));
  }
  for (const d of [root, source]) cpSync(join(REPO_ROOT, "_wxAI", "routing"), join(d, "_wxAI", "routing"), { recursive: true });
  writeFileSync(join(source, "wxkanban-agent", "package.json"), JSON.stringify({ name: "wxkanban-agent", version: "9.9.9" }));
  writeFileSync(join(root, ".wxkanban-project.json"), JSON.stringify({ projectId, kitVersion: "9.9.8" }));

  // The upgrade runs `npm install`; here that must reach no network.
  writeFileSync(join(bin, "npm"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "npm"), 0o755);
  writeFileSync(join(bin, "npm.cmd"), "@exit /b 0\r\n");

  // Loaded into every node process below: writes down the arguments it was started with.
  const argsLog = join(base, "args.log");
  const recorder = join(base, "record-args.mjs");
  writeFileSync(recorder, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv) + "\\n");\n`);

  const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
    const kept = Object.fromEntries(Object.entries(process.env).filter(([k]) => !SETTINGS.test(k)));
    return { ...kept, NODE_OPTIONS: `--import ${pathToFileURL(recorder).href}`, HOME: home, USERPROFILE: home, WXAI_HOME: home, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, ...extra };
  };

  return {
    root,
    home,
    storeFile: join(home, ".wxai", "agentrun-tokens.json"),
    env,
    upgrade: (extra = {}) => {
      const r = spawnSync(
        process.execPath,
        [join(root, "scripts", "upgrade-kit.mjs"), "--source", source, "--yes", "--force", "--skip-setup", "--no-rescue-tokens"],
        { cwd: root, env: env(extra), encoding: "utf-8", timeout: 60_000 },
      );
      return { status: r.status, output: `${r.stdout}${r.stderr}` };
    },
    processArgs: () => readFileSync(argsLog, "utf-8"),
    cleanup: () => rmSync(dirname(root), { recursive: true, force: true }),
  };
}
// [SCOPE 143 / T041] END
