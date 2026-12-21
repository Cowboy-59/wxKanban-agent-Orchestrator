/**
 * SPEC-165 (SCOPE-165) T030 — the push guard and its installer fail closed (DQ-33). Each check copies
 * `_wxAI/remote/*.mjs` into a temp project root, so one script can be taken away, and runs the guard
 * or the installer as a real `node` process the way Claude Code does. No network, no database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, spawnSync } from "child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { delimiter, join, resolve } from "path";

// [SCOPE 165 / T030] BEGIN — push guard and installer fail closed
// [SCOPE 165 / T034] MODIFIED-BY — DQ-37: order, lock, write without the lock
// [SCOPE 165 / T036] MODIFIED-BY — DQ-41: a failed read of the git aliases
const SOURCE = resolve(__dirname, "..", "..", "..", "_wxAI", "remote");
const ID = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
const SENDER = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const READER = "session-push-match.mjs";
const hasGit = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;

// Each check is a real node start: 1-3 s apiece on a machine with antivirus scanning.
vi.setConfig({ testTimeout: 120_000 });

let root: string;
let home: string;
let remote: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "spec165-guard-"));
  home = mkdtempSync(join(tmpdir(), "spec165-guard-home-"));
  remote = join(root, "_wxAI", "remote");
  mkdirSync(remote, { recursive: true });
  // T028: the guard fails closed without a .wxai/ kit project; the fixture is a kit project
  mkdirSync(join(root, ".wxai"), { recursive: true });
  for (const f of readdirSync(SOURCE)) if (f.endsWith(".mjs")) copyFileSync(join(SOURCE, f), join(remote, f));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

/** Git and the hooks see only the temp root's own config: no developer aliases, no system file. */
function isolatedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PROJECT_DIR: root, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
  delete env.WXAI_REMOTE;
  delete env.WXKANBAN_SESSION_WATCH;
  delete env.GIT_CONFIG_GLOBAL;
  delete env.GIT_DIR;
  return env;
}

const statePath = (): string => join(root, ".wxai", "session-state.json");
const readState = (): Record<string, unknown> => JSON.parse(readFileSync(statePath(), "utf8")) as Record<string, unknown>;
const writeTurn = (origin: string): void => {
  mkdirSync(join(root, ".wxai"), { recursive: true });
  writeFileSync(
    statePath(),
    JSON.stringify({ state: "working", origin, sessionId: "sess-1", instruction: { senderUserId: SENDER, senderName: "Andy", head: "run the tests" }, at: new Date().toISOString() }),
  );
};
const instructionTurn = (): void => writeTurn(ID);
const localTurn = (): void => writeTurn("local");

function guard(toolInput: Record<string, unknown>, toolName = "Bash", extraEnv: NodeJS.ProcessEnv = {}, hookCwd?: string): { stdout: string; status: number | null; ms: number } {
  const started = Date.now();
  const input: Record<string, unknown> = { hook_event_name: "PreToolUse", tool_name: toolName, session_id: "sess-1", tool_input: toolInput };
  if (hookCwd !== undefined) input.cwd = hookCwd; // DQ-42: the working directory the hook input names
  const r = spawnSync(process.execPath, [join(remote, "session-push-guard.mjs")], {
    input: JSON.stringify(input),
    env: { ...isolatedEnv(), ...extraEnv },
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  });
  return { stdout: r.stdout, status: r.status, ms: Date.now() - started };
}
const reason = (stdout: string): string => {
  const out = JSON.parse(stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
  expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
  return out.hookSpecificOutput.permissionDecisionReason;
};

describe("FR-010, DQ-33 the push guard fails closed", () => {
  // [SCOPE 165 / T028] item 5: no .wxai/ project folder, or a state file that does not parse: a push is refused.
  // [SCOPE 165 / T028] review item 6 (DQ-23/32/48): the root is CLAUDE_PROJECT_DIR when it holds .wxai/, else the
  // nearest .wxai/ at or above the hook's cwd. No .wxai/ anywhere: no Session Inbox, the command is left alone.
  const guardIn = (cwdDir: string, command: string, env: NodeJS.ProcessEnv): { stdout: string; status: number | null } => {
    const childEnv: NodeJS.ProcessEnv = { ...isolatedEnv(), ...env };
    if (env.CLAUDE_PROJECT_DIR === undefined) delete childEnv.CLAUDE_PROJECT_DIR;
    const r = spawnSync(process.execPath, [join(remote, "session-push-guard.mjs")], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", session_id: "sess-1", cwd: cwdDir, tool_input: { command } }),
      env: childEnv,
      cwd: cwdDir,
      encoding: "utf8",
      timeout: 30_000,
    });
    return { stdout: r.stdout, status: r.status };
  };
  const PUSH = "git " + "pu" + "sh";

  it("T028 review 6: CLAUDE_PROJECT_DIR unset, cwd in a subfolder, instruction turn at the ancestor: the push is refused", () => {
    instructionTurn();
    const sub = join(root, "src", "deeper");
    mkdirSync(sub, { recursive: true });
    const r = guardIn(sub, PUSH, { CLAUDE_PROJECT_DIR: undefined as unknown as string });
    expect(r.status).toBe(0);
    expect(reason(r.stdout)).toContain("never pushes");
  });

  it("T028 review 6: a local turn at the ancestor: the subfolder push is not refused", () => {
    localTurn();
    const sub = join(root, "src");
    mkdirSync(sub, { recursive: true });
    expect(guardIn(sub, PUSH, { CLAUDE_PROJECT_DIR: undefined as unknown as string }).stdout).toBe("");
  });

  it("T028 review 6: no .wxai/ anywhere above the cwd: a git push is allowed (no Session Inbox, no instruction turn)", () => {
    const bare = mkdtempSync(join(tmpdir(), "spec165-bare-"));
    try {
      expect(existsSync(join(bare, ".wxai"))).toBe(false);
      expect(guardIn(bare, PUSH, { CLAUDE_PROJECT_DIR: undefined as unknown as string }).stdout).toBe("");
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });

  it("T028 review 6: CLAUDE_PROJECT_DIR holding no .wxai/ falls back to the cwd's ancestor that does", () => {
    instructionTurn();
    const sub = join(root, "pkg");
    mkdirSync(sub, { recursive: true });
    const other = mkdtempSync(join(tmpdir(), "spec165-env-"));
    try {
      expect(reason(guardIn(sub, PUSH, { CLAUDE_PROJECT_DIR: other }).stdout)).toContain("never pushes");
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("T028 item 5: no .wxai/ in the project root: a push is allowed when no .wxai/ is above it either", () => {
    rmSync(join(root, ".wxai"), { recursive: true, force: true });
    expect(guard({ command: PUSH }).stdout).toBe("");
  });

  it("T028 item 5: a state file that does not parse: a push is refused as unknown, a plain command passes", () => {
    mkdirSync(join(root, ".wxai"), { recursive: true });
    writeFileSync(join(root, ".wxai", "session-state.json"), "{ not a state record");
    const push = guard({ command: "git " + "pu" + "sh" });
    expect(push.status).toBe(0);
    expect(reason(push.stdout)).toContain("cannot tell whether the turn runs a Session Instruction");
    expect(guard({ command: "ls -la" }).stdout).toBe("");
  });

  it("the push reader missing on an instruction turn: every command is refused, naming the file", () => {
    rmSync(join(remote, READER));
    instructionTurn();
    const r = guard({ command: "ls -la" });
    expect(r.status).toBe(0);
    const why = reason(r.stdout);
    expect(why).toContain(READER);
    expect(why).toContain("could not be loaded");
    expect(why).toContain("Do not push");
    // Not shown to push: the reply is not told a push was refused.
    expect(readState().pushRefused).toBeUndefined();
  });

  it("the push reader missing on a local turn: nothing is refused", () => {
    rmSync(join(remote, READER));
    localTurn();
    const r = guard({ command: "git push origin main" });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });

  it("the push reader missing with no state file: nothing is refused", () => {
    rmSync(join(remote, READER));
    const r = guard({ command: "git push origin main" });
    expect(r.stdout).toBe("");
  });

  it("a local turn with a 150 KB command returns at once, not refused (the state is read before the reader)", () => {
    localTurn();
    const command = "git push origin main && " + Array.from({ length: 7000 }, (_, i) => `echo "line ${i}" -"$x"`).join("; ");
    expect(command.length).toBeGreaterThan(150_000);
    const r = guard({ command });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.ms).toBeLessThan(15_000);
  });

  it("a command that is not a string, on an instruction turn, is refused as unclear", () => {
    instructionTurn();
    for (const command of [42, ["git", "push"], { run: "git push" }, true]) {
      const r = guard({ command });
      const why = reason(r.stdout);
      expect(why).toContain("cannot be read as certainly not a git push");
    }
    expect(readState().pushRefused).toBeUndefined();
  });

  it("a non-string command on a local turn is not refused", () => {
    localTurn();
    expect(guard({ command: ["git", "push"] }).stdout).toBe("");
  });

  it.skipIf(!hasGit)("a git alias from the repo's own config (alias.zz = push) is refused as a push", () => {
    const env = isolatedEnv();
    expect(spawnSync("git", ["init", "-q"], { cwd: root, env, encoding: "utf8" }).status).toBe(0);
    expect(spawnSync("git", ["config", "alias.zz", "push"], { cwd: root, env, encoding: "utf8" }).status).toBe(0);
    instructionTurn();
    const why = reason(guard({ command: "git zz origin main" }).stdout);
    expect(why).toContain("CONFIRMED in the room");
    expect(readState().pushRefused).toBe(true);
  });

  it.skipIf(!hasGit)("an alias that does not push is let through; one that runs a shell is refused", () => {
    const env = isolatedEnv();
    spawnSync("git", ["init", "-q"], { cwd: root, env, encoding: "utf8" });
    spawnSync("git", ["config", "alias.st", "status --short"], { cwd: root, env, encoding: "utf8" });
    spawnSync("git", ["config", "alias.sh", "!sh -c 'git push'"], { cwd: root, env, encoding: "utf8" });
    instructionTurn();
    expect(guard({ command: "git st" }).stdout).toBe("");
    expect(guard({ command: "git sh" }).stdout).not.toBe("");
  });

  /** A stand-in `git` first on PATH (POSIX shell script), so the guard's read of the aliases ends the way the script says. */
  const standInGit = (script: string): NodeJS.ProcessEnv => {
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    const file = join(bin, "git");
    writeFileSync(file, `#!/bin/sh\n${script}\n`);
    chmodSync(file, 0o755);
    return { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` };
  };
  const posix = process.platform !== "win32";

  it.skipIf(!posix)("DQ-41: the alias read fails (git exits 128): a subcommand that is not git's own is unclear, git's own is let through", () => {
    const env = standInGit("exit 128");
    instructionTurn();
    const why = reason(guard({ command: "git zz origin main" }, "Bash", env).stdout);
    expect(why).toContain("cannot be read as certainly not a git push");
    expect(readState().pushRefused).toBeUndefined();
    expect(guard({ command: "git status" }, "Bash", env).stdout).toBe("");
    expect(guard({ command: "npm test" }, "Bash", env).stdout).toBe("");
    localTurn();
    expect(guard({ command: "git zz origin main" }, "Bash", env).stdout).toBe("");
  });

  it.skipIf(!posix)("DQ-41: the alias read runs past its limit: unclear, and the guard answers long before the stand-in would end", () => {
    const env = standInGit("exec sleep 25");
    instructionTurn();
    const r = guard({ command: "git zz origin main" }, "Bash", env);
    expect(reason(r.stdout)).toContain("cannot be read as certainly not a git push");
    expect(r.ms).toBeLessThan(20_000);
    expect(readState().pushRefused).toBeUndefined();
    // DQ-42: git's own subcommand is let through all the same
    expect(guard({ command: "git status" }, "Bash", env).stdout).toBe("");
  });

  it.skipIf(!posix)("DQ-41: exit status 1 with something printed is not git's \"no alias set\": unclear", () => {
    const env = standInGit("echo oops; exit 1");
    instructionTurn();
    expect(reason(guard({ command: "git zz origin main" }, "Bash", env).stdout)).toContain("cannot be read as certainly not a git push");
  });

  it.skipIf(!posix)("DQ-41: exit status 1 with nothing printed is \"no alias set\": the subcommand is let through as before", () => {
    const env = standInGit("exit 1");
    instructionTurn();
    expect(guard({ command: "git zz origin main" }, "Bash", env).stdout).toBe("");
  });

  it("DQ-41: git not found: a subcommand that is not git's own is unclear, git's own is let through", () => {
    const empty = join(home, "nothing-here");
    mkdirSync(empty, { recursive: true });
    const env: NodeJS.ProcessEnv = { PATH: empty, Path: empty };
    instructionTurn();
    expect(reason(guard({ command: "git zz origin main" }, "Bash", env).stdout)).toContain("cannot be read as certainly not a git push");
    expect(readState().pushRefused).toBeUndefined();
    expect(guard({ command: "git status" }, "Bash", env).stdout).toBe("");
  });

  it.skipIf(!hasGit)("DQ-41: real git with no alias set (exit 1): a subcommand that is not git's own is let through as before", () => {
    const env = isolatedEnv();
    expect(spawnSync("git", ["init", "-q"], { cwd: root, env, encoding: "utf8" }).status).toBe(0);
    instructionTurn();
    expect(guard({ command: "git zz origin main" }).stdout).toBe("");
  });

  it.skipIf(!hasGit)("DQ-41: real git with a config file it cannot parse: unclear", () => {
    const env = isolatedEnv();
    expect(spawnSync("git", ["init", "-q"], { cwd: root, env, encoding: "utf8" }).status).toBe(0);
    writeFileSync(join(root, ".git", "config"), "[alias\n\tzz = push\n");
    instructionTurn();
    expect(reason(guard({ command: "git zz origin main" }).stdout)).toContain("cannot be read as certainly not a git push");
    expect(guard({ command: "git status" }).stdout).toBe("");
  });

  it.skipIf(!hasGit)("DQ-42: the hook input's working directory is another repository whose config holds alias.zz = push: refused as a push", () => {
    const env = isolatedEnv();
    const other = mkdtempSync(join(tmpdir(), "spec165-guard-other-"));
    try {
      expect(spawnSync("git", ["init", "-q"], { cwd: root, env, encoding: "utf8" }).status).toBe(0);
      expect(spawnSync("git", ["init", "-q"], { cwd: other, env, encoding: "utf8" }).status).toBe(0);
      expect(spawnSync("git", ["config", "alias.zz", "push"], { cwd: other, env, encoding: "utf8" }).status).toBe(0);
      instructionTurn();
      // the project root has no alias zz: let through there
      expect(guard({ command: "git zz origin main" }, "Bash", {}, root).stdout).toBe("");
      const why = reason(guard({ command: "git zz origin main" }, "Bash", {}, other).stdout);
      expect(why).toContain("CONFIRMED in the room");
      expect(readState().pushRefused).toBe(true);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasGit)("DQ-42: the hook input names a working directory that does not exist: the project root's aliases are read", () => {
    const env = isolatedEnv();
    expect(spawnSync("git", ["init", "-q"], { cwd: root, env, encoding: "utf8" }).status).toBe(0);
    expect(spawnSync("git", ["config", "alias.zz", "push"], { cwd: root, env, encoding: "utf8" }).status).toBe(0);
    instructionTurn();
    expect(reason(guard({ command: "git zz origin main" }, "Bash", {}, join(root, "no-such-dir")).stdout)).toContain("CONFIRMED in the room");
    expect(reason(guard({ command: "git zz origin main" }, "Bash", {}, join(root, ".wxai", "session-state.json")).stdout)).toContain("CONFIRMED in the room");
    expect(readState().pushRefused).toBe(true);
  });

  /** Lines the stand-in git appended to its count file: how many times the guard ran git. */
  const gitRuns = (count: string): number => (existsSync(count) ? readFileSync(count, "utf8").split("\n").filter(Boolean).length : 0);

  it.skipIf(!posix)("DQ-42: after a failed read (git exits 128), a line naming three subcommands that are not built in runs git once", () => {
    const count = join(home, "git-runs.txt");
    const env = standInGit(`echo run >> '${count}'; exit 128`);
    instructionTurn();
    const r = guard({ command: "git aa x; git bb x; git zz origin main" }, "Bash", env);
    expect(reason(r.stdout)).toContain("cannot be read as certainly not a git push");
    expect(gitRuns(count)).toBe(1);
  });

  it.skipIf(!posix)("DQ-42: after a read that runs past its limit, git is not run again: one run, and an answer well before the hook's 5 s", () => {
    const count = join(home, "git-runs.txt");
    const env = standInGit(`echo run >> '${count}'; exec sleep 25`);
    instructionTurn();
    const r = guard({ command: "git aa x; git bb x; git zz origin main" }, "Bash", env);
    expect(reason(r.stdout)).toContain("cannot be read as certainly not a git push");
    expect(gitRuns(count)).toBe(1);
    expect(r.ms).toBeLessThan(4_000);
  });

  it.skipIf(!posix)("DQ-42: an alias read whose output is too large to hold (over 1 MiB) is unclear", () => {
    instructionTurn();
    // exit 1 after the flood
    const flood = "head -c 1200000 /dev/zero | tr '\\000' a";
    expect(reason(guard({ command: "git zz origin main" }, "Bash", standInGit(`${flood}; exit 1`)).stdout)).toContain("cannot be read as certainly not a git push");
    // exit 0 after well-formed entries that hold no alias zz: still not read, so unclear, not let through
    const entries = "i=0; while [ $i -lt 60000 ]; do printf 'alias.x%s\\nlog --oneline\\000' $i; i=$((i+1)); done";
    expect(reason(guard({ command: "git zz origin main" }, "Bash", standInGit(`${entries}; exit 0`)).stdout)).toContain("cannot be read as certainly not a git push");
    expect(readState().pushRefused).toBeUndefined();
  });

  it.skipIf(!posix)("DQ-42: exit status 1 printing only white space is not \"nothing printed\": unclear", () => {
    const env = standInGit("printf '   \\n'; exit 1");
    instructionTurn();
    expect(reason(guard({ command: "git zz origin main" }, "Bash", env).stdout)).toContain("cannot be read as certainly not a git push");
    expect(guard({ command: "git status" }, "Bash", env).stdout).toBe("");
  });

  it("the reader present on an instruction turn: a plain command is let through, a push refused", () => {
    instructionTurn();
    expect(guard({ command: "git status && npm test" }).stdout).toBe("");
    expect(reason(guard({ command: "git push origin main" }).stdout)).toContain("CONFIRMED in the room");
    expect(reason(guard({ command: "git push origin main" }, "PowerShell").stdout)).toContain("CONFIRMED in the room");
  });
});

describe("FR-010, DQ-37 the push guard's order and the state lock", () => {
  const marker = (): string => join(root, "reader-marker.txt");
  /** A stand-in reader: leaves a marker when it is loaded and when it is run, then answers `answer`. */
  const standIn = (body: string): void => {
    writeFileSync(
      join(remote, READER),
      [
        'import { appendFileSync, existsSync } from "node:fs";',
        'const marker = new URL("../../reader-marker.txt", import.meta.url);',
        'const lock = new URL("../../.wxai/session-inbox/.state-lock", import.meta.url);',
        'appendFileSync(marker, "loaded\\n");',
        "export function pushVerdict(command) {",
        '  appendFileSync(marker, existsSync(lock) ? "run with the lock held\\n" : "run without the lock\\n");',
        `  ${body}`,
        "}",
        "",
      ].join("\n"),
    );
  };
  const lockPath = (): string => join(root, ".wxai", "session-inbox", ".state-lock");

  it("a local turn: the reader is never loaded, let alone run (the turn record is read first)", () => {
    standIn('return "push";');
    localTurn();
    expect(guard({ command: "git push origin main" }).stdout).toBe("");
    expect(existsSync(marker())).toBe(false);
    // The same stand-in on an instruction turn is loaded and run: the check above can fail.
    instructionTurn();
    expect(reason(guard({ command: "git push origin main" }).stdout)).toContain("CONFIRMED in the room");
    expect(readFileSync(marker(), "utf8")).toBe("loaded\nrun without the lock\n");
  });

  it("an instruction turn: the line is read with the state lock not held, and the refusal is noted after", () => {
    standIn('return "push";');
    instructionTurn();
    expect(reason(guard({ command: "git push origin main" }).stdout)).toContain("CONFIRMED in the room");
    const seen = readFileSync(marker(), "utf8");
    expect(seen).toContain("run without the lock");
    expect(seen).not.toContain("run with the lock held");
    expect(existsSync(lockPath())).toBe(false);
    expect(readState().pushRefused).toBe(true);
  });

  it("a reader that throws, or answers anything but null or 'push', is refused as unclear and not noted as a push", () => {
    instructionTurn();
    for (const body of ['throw new Error("reader broke");', 'return "maybe";', "return undefined;", "return 0;"]) {
      standIn(body);
      const why = reason(guard({ command: "git status" }).stdout);
      expect(why, body).toContain("cannot be read as certainly not a git push");
    }
    expect(readState().pushRefused).toBeUndefined();
  });

  it("VB-3: another holder keeps the state lock: the push is refused and nothing is written to the state", async () => {
    instructionTurn();
    const before = readFileSync(statePath(), "utf8");
    mkdirSync(join(root, ".wxai", "session-inbox"), { recursive: true });
    writeFileSync(lockPath(), "other-holder");
    // The holder keeps its lock fresh (younger than the 2 s stale age) the whole time.
    const holder = spawn(process.execPath, ["-e", `const fs=require("fs");const p=${JSON.stringify(lockPath())};setInterval(()=>{const t=new Date();fs.utimesSync(p,t,t);},100);`], { stdio: "ignore" });
    try {
      await new Promise((ok) => setTimeout(ok, 300));
      const r = guard({ command: "git push origin main" });
      expect(reason(r.stdout)).toContain("CONFIRMED in the room");
      expect(r.ms).toBeLessThan(5_000);
      expect(readFileSync(statePath(), "utf8")).toBe(before);
      expect(readFileSync(lockPath(), "utf8")).toBe("other-holder");
    } finally {
      holder.kill();
    }
    // The lock let go: the same refusal is noted.
    rmSync(lockPath());
    expect(reason(guard({ command: "git push origin main" }).stdout)).toContain("CONFIRMED in the room");
    expect(readState().pushRefused).toBe(true);
  });

  it("FN-11: a 190,000-character printf format on an instruction turn is refused within the hook's 5 s", () => {
    instructionTurn();
    const vals = " a".repeat(1_000);
    const command = `printf '%s${"A".repeat(200_000 - 30 - vals.length)}'${vals} | sh`;
    const r = guard({ command });
    expect(reason(r.stdout)).toContain("cannot be read as certainly not a git push");
    expect(r.ms).toBeLessThan(5_000);
  });
});

describe("FR-010, DQ-33 the installer", () => {
  const settingsFile = (): string => join(root, ".claude", "settings.json");
  type Entry = { matcher?: string; hooks: Array<{ type: string; command: string; timeout?: number }> };
  type Settings = { hooks?: Record<string, Entry[]> };
  const settings = (): Settings => JSON.parse(readFileSync(settingsFile(), "utf8")) as Settings;
  const install = (...args: string[]): { stdout: string; stderr: string; status: number | null } => {
    const r = spawnSync(process.execPath, [join(remote, "install.mjs"), "--root", root, ...args], { env: isolatedEnv(), encoding: "utf8", timeout: 30_000 });
    return { stdout: r.stdout, stderr: r.stderr, status: r.status };
  };
  const guardEntries = (s: Settings): Entry[] =>
    (s.hooks?.PreToolUse ?? []).filter((e) => e.hooks.some((h) => h.command.includes("_wxAI/remote/session-push-guard.mjs")));

  it("installs the guard on Bash, Monitor and PowerShell, and requires the push reader", () => {
    const r = install();
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    const mine = guardEntries(settings());
    expect(mine).toHaveLength(1);
    expect(mine[0].matcher).toBe("Bash|Monitor|PowerShell");
    expect(install("--check").status).toBe(0);
    // The reader is on the installer's list of required scripts.
    const source = readFileSync(join(remote, "install.mjs"), "utf8");
    expect(source).toContain(`'${READER}'`);
  });

  it("an old Bash-only guard entry is upgraded in place, other hooks kept", () => {
    mkdirSync(join(root, ".claude"), { recursive: true });
    const old: Settings = {
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: 'node "${CLAUDE_PROJECT_DIR}/_wxAI/remote/session-push-guard.mjs"', timeout: 5 }] },
          { matcher: "Edit", hooks: [{ type: "command", command: "node other-hook.mjs" }] },
        ],
      },
    };
    writeFileSync(settingsFile(), JSON.stringify(old, null, 2));
    expect(install("--check").status).toBe(1);
    const r = install();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("installed");
    const s = settings();
    const mine = guardEntries(s);
    expect(mine).toHaveLength(1);
    expect(mine[0].matcher).toBe("Bash|Monitor|PowerShell");
    expect((s.hooks?.PreToolUse ?? []).some((e) => e.matcher === "Edit")).toBe(true);
    expect(install("--check").status).toBe(0);
  });

  it("--uninstall removes the guard and leaves other hooks alone", () => {
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(settingsFile(), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "node other-hook.mjs" }] }] } }));
    expect(install().status).toBe(0);
    expect(guardEntries(settings())).toHaveLength(1);
    const r = install("--uninstall");
    expect(r.status).toBe(0);
    const s = settings();
    expect(guardEntries(s)).toHaveLength(0);
    expect(s.hooks?.PreToolUse).toHaveLength(1);
    expect(s.hooks?.PreToolUse?.[0].matcher).toBe("Edit");
  });

  it("a missing hook script ends install and --check with a non-zero exit, naming it", () => {
    rmSync(join(remote, READER));
    const r = install();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(READER);
    // The settings are still written; the warning and the exit code say the install is not whole.
    expect(guardEntries(settings())).toHaveLength(1);
    const c = install("--check");
    expect(c.status).not.toBe(0);
    expect(c.stderr).toContain(READER);
    // Uninstall does not need the scripts.
    expect(install("--uninstall").status).toBe(0);
    expect(existsSync(settingsFile())).toBe(true);
  });
});
// [SCOPE 165 / T030] END

// [SCOPE 165 / T037] BEGIN — T037 group B4: the guard's worst-case wall time, the installer's timeouts, idempotence and exit paths (FR-003, FR-010)
describe("T037 B4 the guard's worst case and the installer's written entries and exit paths", () => {
  const stateLock = (): string => join(root, ".wxai", "session-inbox", ".state-lock");
  const settingsPath = (): string => join(root, ".claude", "settings.json");
  type HookCmd = { type: string; command: string; timeout?: number };
  type Entry = { matcher?: string; hooks: HookCmd[] };
  const runInstall = (...args: string[]): { stdout: string; stderr: string; status: number | null } => {
    const r = spawnSync(process.execPath, [join(remote, "install.mjs"), "--root", root, ...args], { env: isolatedEnv(), encoding: "utf8", timeout: 30_000 });
    return { stdout: r.stdout, stderr: r.stderr, status: r.status };
  };
  const cmdOf = (script: string): string => 'node "${CLAUDE_PROJECT_DIR}/_wxAI/remote/' + script + '"';

  it.skipIf(process.platform === "win32")("TC-SEC-088-B2: a slow git config read, a hostile 8,000-command line and a held state lock still deny within 5 s", async () => {
    // A stand-in git first on PATH: 1.4 s on the alias read, then "no alias set" (exit 1, nothing printed).
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    const calls = join(home, "git-calls.txt");
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\necho "$*" >> "${calls}"\ncase "$*" in *config*--get-regexp*) sleep 1.4; exit 1;; esac\nexit 1\n`,
    );
    chmodSync(join(bin, "git"), 0o755);
    const env: NodeJS.ProcessEnv = { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` };
    instructionTurn();
    const before = readFileSync(statePath(), "utf8");
    // The state lock held fresh (younger than its 2 s stale age) by another process.
    mkdirSync(join(root, ".wxai", "session-inbox"), { recursive: true });
    writeFileSync(stateLock(), "other-holder");
    const holder = spawn(process.execPath, ["-e", `const fs=require("fs");const p=${JSON.stringify(stateLock())};setInterval(()=>{const t=new Date();fs.utimesSync(p,t,t);},100);`], { stdio: "ignore" });
    try {
      await new Promise((ok) => setTimeout(ok, 300));
      // M9 hostile line 3: 8,000 x `git z<i>;` then git push.
      const command = `${Array.from({ length: 8_000 }, (_, i) => `git z${i}`).join(";")};git push`;
      const r = guard({ command }, "Bash", env);
      expect(r.status).toBe(0);
      const out = JSON.parse(r.stdout) as { hookSpecificOutput: { hookEventName: string; permissionDecision: string } };
      expect(out.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
      expect(r.ms).toBeLessThan(5_000);
      // The slow alias read did run (the worst case was played, not skipped).
      expect(readFileSync(calls, "utf8")).toContain("--get-regexp");
      // Postcondition: the lock was held, so the state is byte for byte as it was.
      expect(readFileSync(statePath(), "utf8")).toBe(before);
      expect(readFileSync(stateLock(), "utf8")).toBe("other-holder");
    } finally {
      holder.kill();
    }
  });

  it("TC-FN-301-B1: install writes timeouts 5/5/5/10 for feed, claim, guard and inbox Stop, and a second run leaves the file byte-identical", () => {
    expect(existsSync(settingsPath())).toBe(false);
    // Step 1: the four entries, as written.
    const first = runInstall();
    expect(first.status).toBe(0);
    const written = readFileSync(settingsPath(), "utf8");
    const s = JSON.parse(written) as { hooks: Record<string, Entry[]> };
    expect(Object.keys(s.hooks).sort()).toEqual(["PreToolUse", "Stop", "UserPromptSubmit"]);
    expect(s.hooks.Stop).toEqual([
      { hooks: [{ type: "command", command: cmdOf("session-feed-hook.mjs"), timeout: 5 }] },
      { hooks: [{ type: "command", command: cmdOf("session-inbox-hook.mjs"), timeout: 10 }] },
    ]);
    expect(s.hooks.UserPromptSubmit).toEqual([{ hooks: [{ type: "command", command: cmdOf("session-claim-hook.mjs"), timeout: 5 }] }]);
    expect(s.hooks.PreToolUse).toEqual([{ matcher: "Bash|Monitor|PowerShell", hooks: [{ type: "command", command: cmdOf("session-push-guard.mjs"), timeout: 5 }] }]);
    // Step 2: a second run changes nothing.
    const bytes = readFileSync(settingsPath());
    const second = runInstall();
    expect(second.status).toBe(0);
    expect(second.stdout).toContain("already current");
    expect(readFileSync(settingsPath()).equals(bytes)).toBe(true);
  });

  it("TC-FN-303-N1: unreadable settings exit 2 with 'nothing was changed' and bytes kept; --check with no settings exits 1 and writes none", () => {
    // Step 1: malformed settings.
    mkdirSync(join(root, ".claude"), { recursive: true });
    const malformed = '{ "hooks": ';
    writeFileSync(settingsPath(), malformed);
    const r = runInstall();
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("nothing was changed");
    expect(readFileSync(settingsPath(), "utf8")).toBe(malformed);
    // Step 2: no settings file, --check.
    rmSync(settingsPath());
    const c = runInstall("--check");
    expect(c.status).toBe(1);
    expect(c.stdout).toContain("are missing");
    expect(existsSync(settingsPath())).toBe(false);
  });
});
// [SCOPE 165 / T037] END
