/**
 * SPEC-165 T025 (FR-005, DQ-16): the launcher starts the Project Agent with WXAI_REMOTE=1, so every
 * process the agent starts inherits the mark and none of them claims the Session Inbox.
 *
 * The launcher finds the agent from its own location, so the test runs a copy of it in a sandbox
 * tree whose "compiled bundle" is a stub that writes down the environment it was started with.
 * Nothing here starts the real agent.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// [SCOPE 165 / T025] BEGIN — project agent launcher environment tests
const LAUNCHER = resolve(__dirname, "..", "..", "apps", "remote-bridge", "bin", "project-agent.mjs");

const STUB = [
  "const { writeFileSync } = require('node:fs');",
  "const { join } = require('node:path');",
  "writeFileSync(join(__dirname, 'seen.json'), JSON.stringify({",
  "  remote: process.env.WXAI_REMOTE ?? null,",
  "  root: process.env.WXKANBAN_REPO_ROOT ?? null,",
  "  probe: process.env.SPEC165_T025_PROBE ?? null,",
  "  argv: process.argv.slice(2),",
  "  cwd: process.cwd(),",
  "}));",
  "",
].join("\n");

type Seen = { remote: string | null; root: string | null; probe: string | null; argv: string[]; cwd: string };

describe("SPEC-165 T025 the launcher starts the Project Agent as the agent's own (DQ-16)", () => {
  let sandbox = "";
  let launcher = "";
  let dist = "";

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "spec165-t025-"));
    const bin = join(sandbox, "wxkanban-agent", "apps", "remote-bridge", "bin");
    dist = join(sandbox, "wxkanban-agent", "dist");
    mkdirSync(bin, { recursive: true });
    mkdirSync(dist, { recursive: true });
    launcher = join(bin, "project-agent.mjs");
    copyFileSync(LAUNCHER, launcher);
    writeFileSync(join(dist, "remote-bridge.cjs"), STUB);
  });

  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  const run = (env: NodeJS.ProcessEnv, args: string[] = []): Seen => {
    const result = spawnSync(process.execPath, [launcher, ...args], { env, encoding: "utf8", timeout: 20_000 });
    expect(result.status).toBe(0);
    return JSON.parse(readFileSync(join(dist, "seen.json"), "utf8")) as Seen;
  };

  const without = (name: string): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env[name];
    return env;
  };

  it("sets WXAI_REMOTE=1 when the caller's environment has none", () => {
    const seen = run(without("WXAI_REMOTE"));
    expect(seen.remote).toBe("1");
  });

  it("sets WXAI_REMOTE=1 over any other value the caller had", () => {
    const seen = run({ ...process.env, WXAI_REMOTE: "0" });
    expect(seen.remote).toBe("1");
  });

  it("keeps the rest of the environment, the project root and the agent mode", () => {
    const seen = run({ ...without("WXAI_REMOTE"), SPEC165_T025_PROBE: "kept" }, ["--extra"]);
    expect(seen.probe).toBe("kept");
    expect(resolve(seen.root ?? "")).toBe(resolve(sandbox));
    expect(seen.argv).toEqual(["--project-agent", "--extra"]);
  });
});
// [SCOPE 165 / T025] END
