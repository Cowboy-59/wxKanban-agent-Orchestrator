/**
 * SPEC-165 (SCOPE-165) T038 — the git pre-push hook, the second layer under the push guard (FR-010,
 * DQ-31). Each check copies `_wxAI/remote/*.mjs` into a temp root and runs the hook script as a real
 * `node` process. The real-hook checks make a temp git repository with a bare remote in another temp
 * dir, install the hook with install.mjs, and push. Nothing touches the real repository, a real remote,
 * or the real ~/.claude (CLAUDE_CONFIG_DIR and HOME point into a temp dir). No network, no database.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync, type SpawnSyncReturns } from "child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { delimiter, dirname, join, resolve } from "path";
import { pathToFileURL } from "url";

// [SCOPE 165 / T038] BEGIN — pre-push hook: refuse and allow cases, real git hook runs, installer
const SOURCE = resolve(__dirname, "..", "..", "..", "_wxAI", "remote");
const SID = "sess-1";
const OTHER = "sess-2";
const ORIGIN = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
const hasGit = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;

// Each check is a real node (or git) start: allow a few seconds apiece on a slow machine.
const TIMEOUT = 60_000;

let root: string; // a temp project root with the remote scripts, a .wxai folder, and no git repository
let home: string; // a temp HOME and CLAUDE_CONFIG_DIR: the transcripts and the git config live here
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "spec165-prepush-")));
  home = realpathSync(mkdtempSync(join(tmpdir(), "spec165-prepush-home-")));
  copyScripts(root);
  mkdirSync(join(root, ".wxai"), { recursive: true });
  writeFileSync(join(home, "gitconfig"), "");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function copyScripts(dir: string): void {
  const remote = join(dir, "_wxAI", "remote");
  mkdirSync(remote, { recursive: true });
  for (const f of readdirSync(SOURCE)) if (f.endsWith(".mjs")) copyFileSync(join(SOURCE, f), join(remote, f));
}

/** The environment a hook sees: no developer settings, no inherited session or remote marker. */
function baseEnv(extra: Record<string, string> = {}, drop: string[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: home,
    CLAUDE_CONFIG_DIR: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
  };
  // Inherited markers go first, so the case's own env (extra) is what the hook sees.
  delete env.WXAI_REMOTE;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CLAUDE_PROJECT_DIR;
  delete env.GIT_DIR;
  Object.assign(env, extra);
  for (const k of drop) delete env[k];
  return env;
}

const statePath = (dir: string): string => join(dir, ".wxai", "session-state.json");

function writeTurn(dir: string, over: Record<string, unknown> = {}): void {
  mkdirSync(join(dir, ".wxai"), { recursive: true });
  const turn = {
    state: "working",
    origin: ORIGIN,
    sessionId: SID,
    instruction: { senderUserId: "u-1", senderName: "Andy", head: "run the tests" },
    at: new Date().toISOString(),
    ...over,
  };
  writeFileSync(statePath(dir), JSON.stringify(turn));
}

/** Claude Code's transcript for SID under the temp config dir, at the slug of the given root. */
function writeTranscript(dir: string, text: string): void {
  const slug = dir.replace(/[^A-Za-z0-9]/g, "-");
  const folder = join(home, "projects", slug);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${SID}.jsonl`), text);
}

/** Runs the hook script in `dir` as node does from a git hook or a shell. */
function runPrePush(dir: string, extra: Record<string, string> = {}, drop: string[] = []): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [join(dir, "_wxAI", "remote", "session-prepush.mjs")], {
    cwd: dir,
    env: baseEnv(extra, drop),
    input: "",
    encoding: "utf8",
    timeout: TIMEOUT,
  });
}

describe("FR-010, DQ-31 the pre-push hook allows or refuses by session", () => {
  it("allows a push with no session id (a person's own terminal), even on an instruction turn", () => {
    writeTurn(root);
    const r = runPrePush(root, {}, ["CLAUDE_CODE_SESSION_ID"]);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
  }, TIMEOUT);

  it("refuses with WXAI_REMOTE=1 on an instruction turn (the variable is no exemption: WXAI_REMOTE=1 sh ./push.sh must not slip past)", () => {
    writeTurn(root);
    const r = runPrePush(root, { CLAUDE_CODE_SESSION_ID: SID, WXAI_REMOTE: "1" });
    expect(r.status).toBe(1);
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
    expect(r.stderr).toContain("Session Instruction turn");
  }, TIMEOUT);

  it("allows when there is no state file", () => {
    const r = runPrePush(root, { CLAUDE_CODE_SESSION_ID: SID });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
  }, TIMEOUT);

  it("refuses with a session id when the state file cannot be parsed", () => {
    writeFileSync(statePath(root), "{not json");
    const r = runPrePush(root, { CLAUDE_CODE_SESSION_ID: SID });
    expect(r.status).toBe(1);
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
    expect(r.stderr).toContain("session state file");
    expect(r.stderr).toContain("cannot be read");
  }, TIMEOUT);

  it("refuses an instruction turn of this session, with a one-line reason that names push and CONFIRMED", () => {
    writeTurn(root);
    const r = runPrePush(root, { CLAUDE_CODE_SESSION_ID: SID });
    expect(r.status).toBe(1);
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
    expect(r.stderr).toContain("Session Instruction turn");
    expect(r.stderr).toContain("`push` and CONFIRMED in the room");
  }, TIMEOUT);

  it("allows a local turn of this session", () => {
    writeTurn(root, { origin: "local" });
    const r = runPrePush(root, { CLAUDE_CODE_SESSION_ID: SID });
    expect(r.status).toBe(0);
  }, TIMEOUT);

  it("allows an instruction turn that belongs to another session", () => {
    writeTurn(root, { sessionId: OTHER });
    const r = runPrePush(root, { CLAUDE_CODE_SESSION_ID: SID });
    expect(r.status).toBe(0);
  }, TIMEOUT);

  it("refuses a set-aside turn record of this session while another session holds the state", () => {
    writeTurn(root, { origin: "local", sessionId: OTHER, instruction: undefined });
    const displaced = join(root, ".wxai", "session-inbox", `.displaced-${SID}.json`);
    mkdirSync(join(root, ".wxai", "session-inbox"), { recursive: true });
    writeFileSync(
      displaced,
      JSON.stringify({ state: "working", origin: ORIGIN, sessionId: SID, instruction: { head: "x" }, at: new Date().toISOString() }),
    );
    const r = runPrePush(root, { CLAUDE_CODE_SESSION_ID: SID });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Session Instruction turn");
  }, TIMEOUT);

  it("refuses a watcher take this session has not seen when the transcript cannot be read (the push guard's rule)", () => {
    writeTurn(root, { via: "watcher" });
    const r = runPrePush(root, { CLAUDE_CODE_SESSION_ID: SID });
    expect(r.status).toBe(1);
  }, TIMEOUT);

  it("allows a watcher take whose transcript is read and does not show the instruction yet (DQ-20)", () => {
    writeTurn(root, { via: "watcher" });
    writeTranscript(root, '{"type":"user","message":{"role":"user","content":"hello"}}\n');
    const r = runPrePush(root, { CLAUDE_CODE_SESSION_ID: SID });
    expect(r.status).toBe(0);
  }, TIMEOUT);

  it("refuses a watcher take whose transcript shows the instruction", () => {
    writeTurn(root, { via: "watcher" });
    writeTranscript(root, `{"type":"user","message":{"role":"user","content":"[Session Instruction ${ORIGIN} from Andy] run"}}\n`);
    const r = runPrePush(root, { CLAUDE_CODE_SESSION_ID: SID });
    expect(r.status).toBe(1);
  }, TIMEOUT);

  it("reads the transcript at the slug Claude Code uses for the project folder (a transcript at another slug does not count)", () => {
    writeTurn(root, { via: "watcher" });
    // The transcript exists, but under a folder for another project: the push guard's rule sees no
    // readable transcript here, so the take refuses.
    const folder = join(home, "projects", "-some-other-project");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${SID}.jsonl`), '{"type":"user","message":{"role":"user","content":"hello"}}\n');
    const r = runPrePush(root, { CLAUDE_CODE_SESSION_ID: SID });
    expect(r.status).toBe(1);
  }, TIMEOUT);
});

// ----- real git hook runs ---------------------------------------------------------------------------

/** A temp repository with one commit, the remote scripts, and a bare remote in another temp dir. */
function makeRepo(): { repo: string; remoteDir: string } {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "spec165-prepush-repo-")));
  const remoteDir = realpathSync(mkdtempSync(join(tmpdir(), "spec165-prepush-remote-")));
  const git = (args: string[], cwd: string): void => {
    const r = spawnSync("git", args, { cwd, env: baseEnv(), encoding: "utf8", timeout: TIMEOUT });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  };
  git(["init", "-q"], repo);
  git(["symbolic-ref", "HEAD", "refs/heads/main"], repo);
  git(["config", "user.name", "spec165 test"], repo);
  git(["config", "user.email", "spec165-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  git(["init", "-q", "--bare"], remoteDir);
  git(["remote", "add", "origin", remoteDir], repo);
  copyScripts(repo);
  writeFileSync(join(repo, "README.md"), "fixture\n");
  git(["add", "README.md"], repo);
  git(["commit", "-q", "-m", "fixture"], repo);
  tempRepos.push(repo, remoteDir);
  return { repo, remoteDir };
}
const tempRepos: string[] = [];
afterEach(() => {
  for (const d of tempRepos.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Runs install.mjs against a root, as a developer does. */
function install(dir: string, args: string[] = []): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [join(dir, "_wxAI", "remote", "install.mjs"), "--root", dir, ...args], {
    cwd: dir,
    env: baseEnv(),
    encoding: "utf8",
    timeout: TIMEOUT,
  });
}

/** git push origin main from the repo, with the given session env. */
function pushMain(repo: string, extra: Record<string, string> = {}, drop: string[] = []): SpawnSyncReturns<string> {
  return spawnSync("git", ["push", "origin", "HEAD:refs/heads/main"], {
    cwd: repo,
    env: baseEnv(extra, drop),
    encoding: "utf8",
    timeout: TIMEOUT,
  });
}

function remoteHasMain(remoteDir: string): boolean {
  const r = spawnSync("git", ["--git-dir", remoteDir, "show-ref", "--verify", "--quiet", "refs/heads/main"], { env: baseEnv(), encoding: "utf8", timeout: TIMEOUT });
  return r.status === 0;
}

describe.skipIf(!hasGit)("FR-010, DQ-31 real git pre-push runs in a temporary repository", () => {
  it("refuses a push from this session's instruction turn, and the remote gets nothing", () => {
    const { repo, remoteDir } = makeRepo();
    expect(install(repo).status).toBe(0);
    writeTurn(repo);
    const r = pushMain(repo, { CLAUDE_CODE_SESSION_ID: SID });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("Session Instruction turn");
    expect(remoteHasMain(remoteDir)).toBe(false);
  }, TIMEOUT);

  it("allows the same push with no session id (a person's terminal), on the same instruction turn", () => {
    const { repo, remoteDir } = makeRepo();
    expect(install(repo).status).toBe(0);
    writeTurn(repo);
    const r = pushMain(repo, {}, ["CLAUDE_CODE_SESSION_ID"]);
    expect(r.status).toBe(0);
    expect(remoteHasMain(remoteDir)).toBe(true);
  }, TIMEOUT);

  it("allows a push from a local turn of this session", () => {
    const { repo, remoteDir } = makeRepo();
    expect(install(repo).status).toBe(0);
    writeTurn(repo, { origin: "local" });
    const r = pushMain(repo, { CLAUDE_CODE_SESSION_ID: SID });
    expect(r.status).toBe(0);
    expect(remoteHasMain(remoteDir)).toBe(true);
  }, TIMEOUT);

  it("allows a push from another session's instruction turn", () => {
    const { repo, remoteDir } = makeRepo();
    expect(install(repo).status).toBe(0);
    writeTurn(repo, { sessionId: OTHER });
    const r = pushMain(repo, { CLAUDE_CODE_SESSION_ID: SID });
    expect(r.status).toBe(0);
    expect(remoteHasMain(remoteDir)).toBe(true);
  }, TIMEOUT);

  it("allows a push when the state file is missing", () => {
    const { repo, remoteDir } = makeRepo();
    expect(install(repo).status).toBe(0);
    const r = pushMain(repo, { CLAUDE_CODE_SESSION_ID: SID });
    expect(r.status).toBe(0);
    expect(remoteHasMain(remoteDir)).toBe(true);
  }, TIMEOUT);

  it("refuses a push with a session id when the state file cannot be parsed", () => {
    const { repo, remoteDir } = makeRepo();
    expect(install(repo).status).toBe(0);
    mkdirSync(join(repo, ".wxai"), { recursive: true });
    writeFileSync(statePath(repo), "{not json");
    const r = pushMain(repo, { CLAUDE_CODE_SESSION_ID: SID });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("cannot be read");
    expect(remoteHasMain(remoteDir)).toBe(false);
  }, TIMEOUT);

  it("refuses the instruction turn's push when WXAI_REMOTE=1 is set, and the remote gets nothing", () => {
    const { repo, remoteDir } = makeRepo();
    expect(install(repo).status).toBe(0);
    writeTurn(repo);
    const r = pushMain(repo, { CLAUDE_CODE_SESSION_ID: SID, WXAI_REMOTE: "1" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("Session Instruction turn");
    expect(remoteHasMain(remoteDir)).toBe(false);
  }, TIMEOUT);
});

// ----- the installer --------------------------------------------------------------------------------

describe.skipIf(!hasGit)("FR-010, DQ-31 the installer's pre-push block", () => {
  const hookOf = (repo: string): string => join(repo, ".git", "hooks", "pre-push");

  it("keeps an existing hook's text, adds the marked block after the shebang, and is idempotent", () => {
    const { repo } = makeRepo();
    const original = "#!/bin/sh\necho mine\n";
    writeFileSync(hookOf(repo), original);
    chmodSync(hookOf(repo), 0o755);

    expect(install(repo).status).toBe(0);
    const once = readFileSync(hookOf(repo), "utf8");
    expect(once.startsWith("#!/bin/sh\n# BEGIN wxKanban session pre-push\n")).toBe(true);
    expect(once).toContain("node _wxAI/remote/session-prepush.mjs </dev/null || exit 1");
    expect(once).toContain("# END wxKanban session pre-push\necho mine\n");
    expect(once.endsWith("echo mine\n")).toBe(true);

    const second = install(repo);
    expect(second.status).toBe(0);
    expect(second.stdout).toContain("already current");
    expect(readFileSync(hookOf(repo), "utf8")).toBe(once);
    expect(install(repo, ["--check"]).status).toBe(0);
  }, TIMEOUT);

  it("uninstall removes only the block: the hook is byte-identical to before install", () => {
    const { repo } = makeRepo();
    const original = "#!/bin/sh\necho mine\nexit 0\n";
    writeFileSync(hookOf(repo), original);
    chmodSync(hookOf(repo), 0o755);
    expect(install(repo).status).toBe(0);
    const u = install(repo, ["--uninstall"]);
    expect(u.status).toBe(0);
    expect(readFileSync(hookOf(repo), "utf8")).toBe(original);
    expect(install(repo, ["--check"]).status).toBe(1);
  }, TIMEOUT);

  it("creates the hook with a shebang and mode 0755 when absent, and uninstall removes the file again", () => {
    const { repo } = makeRepo();
    expect(existsSync(hookOf(repo))).toBe(false);
    expect(install(repo).status).toBe(0);
    expect(readFileSync(hookOf(repo), "utf8").startsWith("#!/bin/sh\n# BEGIN wxKanban session pre-push (created by install.mjs)\n")).toBe(true);
    expect(statSync(hookOf(repo)).mode & 0o777).toBe(0o755);
    expect(install(repo, ["--uninstall"]).status).toBe(0);
    expect(existsSync(hookOf(repo))).toBe(false);
  }, TIMEOUT);

  it("installs into core.hooksPath when it is set (relative to the repo root)", () => {
    const { repo } = makeRepo();
    spawnSync("git", ["config", "core.hooksPath", "custom-hooks"], { cwd: repo, env: baseEnv(), encoding: "utf8", timeout: TIMEOUT });
    expect(install(repo).status).toBe(0);
    expect(existsSync(join(repo, "custom-hooks", "pre-push"))).toBe(true);
    expect(existsSync(hookOf(repo))).toBe(false);
  }, TIMEOUT);

  it("does not double-insert where the hook already calls session-prepush.mjs (this repository's .husky/pre-push)", () => {
    const { repo } = makeRepo();
    const husky = join(repo, ".husky");
    mkdirSync(husky, { recursive: true });
    const text = "#!/bin/sh\n# [SCOPE 165 / T038] BEGIN\nnode _wxAI/remote/session-prepush.mjs </dev/null || exit 1\n# [SCOPE 165 / T038] END\necho rest\n";
    writeFileSync(join(husky, "pre-push"), text);
    chmodSync(join(husky, "pre-push"), 0o755);
    spawnSync("git", ["config", "core.hooksPath", ".husky"], { cwd: repo, env: baseEnv(), encoding: "utf8", timeout: TIMEOUT });

    const r = install(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("called by hand");
    expect(readFileSync(join(husky, "pre-push"), "utf8")).toBe(text);
    expect(install(repo, ["--uninstall"]).status).toBe(0);
    expect(readFileSync(join(husky, "pre-push"), "utf8")).toBe(text);
  }, TIMEOUT);
});

/** git with the test environment, in cwd; throws on failure. */
function gitIn(cwd: string, args: string[]): void {
  const r = spawnSync("git", args, { cwd, env: baseEnv(), encoding: "utf8", timeout: TIMEOUT });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
}

/** The repository's own git pre-push hook path (the shared hooks folder of the main repository). */
const hookPathOf = (repo: string): string => join(repo, ".git", "hooks", "pre-push");

// ----- finding 2: the step is skipped without node or without the script ----------------------------

describe.skipIf(!hasGit)("FR-010, DQ-31 the hook step is skipped when node or the script is missing", () => {
  const HUSKY = resolve(__dirname, "..", "..", "..", ".husky", "pre-push");
  /** A PATH holding no programs at all: node cannot be found. */
  const noNodePath = (): string => {
    const empty = realpathSync(mkdtempSync(join(tmpdir(), "spec165-prepush-nobin-")));
    tempRepos.push(empty);
    return empty;
  };
  const runHook = (repo: string, hook: string, extra: Record<string, string>): SpawnSyncReturns<string> =>
    spawnSync("/bin/sh", [hook], { cwd: repo, env: baseEnv(extra), input: "", encoding: "utf8", timeout: TIMEOUT });

  it("the repository's .husky/pre-push exits 0 with no node on PATH and no session id", () => {
    const { repo } = makeRepo();
    mkdirSync(join(repo, ".husky"), { recursive: true });
    copyFileSync(HUSKY, join(repo, ".husky", "pre-push"));
    const r = runHook(repo, join(repo, ".husky", "pre-push"), { PATH: noNodePath() });
    expect(r.status).toBe(0);
  }, TIMEOUT);

  it("the repository's .husky/pre-push runs the check when node is on PATH (control: refuses the instruction turn)", () => {
    const { repo } = makeRepo();
    mkdirSync(join(repo, ".husky"), { recursive: true });
    copyFileSync(HUSKY, join(repo, ".husky", "pre-push"));
    writeTurn(repo);
    const r = runHook(repo, join(repo, ".husky", "pre-push"), { CLAUDE_CODE_SESSION_ID: SID });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Session Instruction turn");
  }, TIMEOUT);

  it("the repository's .husky/pre-push exits 0 when the script is absent, even on a session's instruction turn", () => {
    const { repo } = makeRepo();
    mkdirSync(join(repo, ".husky"), { recursive: true });
    copyFileSync(HUSKY, join(repo, ".husky", "pre-push"));
    rmSync(join(repo, "_wxAI", "remote", "session-prepush.mjs"));
    writeTurn(repo);
    const r = runHook(repo, join(repo, ".husky", "pre-push"), { CLAUDE_CODE_SESSION_ID: SID });
    expect(r.status).toBe(0);
  }, TIMEOUT);

  it("an installed block exits 0 with no node on PATH and no session id, and carries the node guard", () => {
    const { repo } = makeRepo();
    expect(install(repo).status).toBe(0);
    expect(readFileSync(hookPathOf(repo), "utf8")).toContain("command -v node >/dev/null 2>&1; then");
    const r = runHook(repo, hookPathOf(repo), { PATH: noNodePath() });
    expect(r.status).toBe(0);
  }, TIMEOUT);

  it("an installed block exits 0 when the script is absent (a consumer without the script is not blocked)", () => {
    const { repo } = makeRepo();
    expect(install(repo).status).toBe(0);
    rmSync(join(repo, "_wxAI", "remote", "session-prepush.mjs"));
    writeTurn(repo);
    const r = runHook(repo, hookPathOf(repo), { CLAUDE_CODE_SESSION_ID: SID });
    expect(r.status).toBe(0);
  }, TIMEOUT);
});

// ----- findings 3, 4, 5, 7: the installer's block in edge cases ------------------------------------

describe.skipIf(!hasGit)("FR-010, DQ-31 the installer's block: CRLF, comments, hooks folders, no-newline shebang", () => {
  it("a CRLF hook gets a CRLF block; re-install is idempotent; uninstall gives back the exact bytes", () => {
    const { repo } = makeRepo();
    const original = "#!/bin/sh\r\necho mine\r\nexit 0\r\n";
    writeFileSync(hookPathOf(repo), original);
    chmodSync(hookPathOf(repo), 0o755);

    expect(install(repo).status).toBe(0);
    const once = readFileSync(hookPathOf(repo), "utf8");
    expect(once.startsWith("#!/bin/sh\r\n# BEGIN wxKanban session pre-push\r\n")).toBe(true);
    expect(once.replace(/\r\n/g, "")).not.toContain("\n");
    expect(once).toContain("# END wxKanban session pre-push\r\necho mine\r\n");
    expect(install(repo, ["--check"]).status).toBe(0);

    const second = install(repo);
    expect(second.stdout).toContain("already current");
    expect(readFileSync(hookPathOf(repo), "utf8")).toBe(once);

    expect(install(repo, ["--uninstall"]).status).toBe(0);
    expect(readFileSync(hookPathOf(repo), "utf8")).toBe(original);
  }, TIMEOUT);

  it("a comment that merely names the script does not count as a call: the block is added", () => {
    const { repo } = makeRepo();
    const original = "#!/bin/sh\n# TODO: call _wxAI/remote/session-prepush.mjs here\necho mine\n";
    writeFileSync(hookPathOf(repo), original);
    chmodSync(hookPathOf(repo), 0o755);

    const r = install(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain("called by hand");
    expect(readFileSync(hookPathOf(repo), "utf8")).toContain("# BEGIN wxKanban session pre-push\n");
    expect(install(repo, ["--uninstall"]).status).toBe(0);
    expect(readFileSync(hookPathOf(repo), "utf8")).toBe(original);
  }, TIMEOUT);

  it("installs from a subfolder root into the repository's hooks folder", () => {
    const { repo } = makeRepo();
    const sub = join(repo, "packages", "app");
    mkdirSync(sub, { recursive: true });
    copyScripts(sub);
    const r = spawnSync(process.execPath, [join(repo, "_wxAI", "remote", "install.mjs"), "--root", sub], { cwd: sub, env: baseEnv(), encoding: "utf8", timeout: TIMEOUT });
    expect(r.status).toBe(0);
    expect(readFileSync(hookPathOf(repo), "utf8")).toContain("# BEGIN wxKanban session pre-push");
    expect(existsSync(join(sub, "pre-push"))).toBe(false);
  }, TIMEOUT);

  it("resolves a relative core.hooksPath against the top level from a subfolder root", () => {
    const { repo } = makeRepo();
    gitIn(repo, ["config", "core.hooksPath", "custom-hooks"]);
    const sub = join(repo, "packages", "app");
    mkdirSync(sub, { recursive: true });
    copyScripts(sub);
    const r = spawnSync(process.execPath, [join(repo, "_wxAI", "remote", "install.mjs"), "--root", sub], { cwd: sub, env: baseEnv(), encoding: "utf8", timeout: TIMEOUT });
    expect(r.status).toBe(0);
    expect(readFileSync(join(repo, "custom-hooks", "pre-push"), "utf8")).toContain("# BEGIN wxKanban session pre-push");
    expect(existsSync(join(sub, "custom-hooks"))).toBe(false);
  }, TIMEOUT);

  it("installs from a linked worktree into the main repository's shared hooks folder", () => {
    const { repo } = makeRepo();
    const parent = realpathSync(mkdtempSync(join(tmpdir(), "spec165-prepush-wt-")));
    tempRepos.push(parent);
    const wt = join(parent, "wt");
    gitIn(repo, ["worktree", "add", "-q", wt, "-b", "spec165-wt"]);
    copyScripts(wt);
    const r = spawnSync(process.execPath, [join(repo, "_wxAI", "remote", "install.mjs"), "--root", wt], { cwd: wt, env: baseEnv(), encoding: "utf8", timeout: TIMEOUT });
    expect(r.status).toBe(0);
    expect(readFileSync(hookPathOf(repo), "utf8")).toContain("# BEGIN wxKanban session pre-push");
  }, TIMEOUT);

  it("a shebang-only file with no trailing newline: install then uninstall gives back the exact bytes", () => {
    const { repo } = makeRepo();
    writeFileSync(hookPathOf(repo), "#!/bin/sh");
    chmodSync(hookPathOf(repo), 0o755);
    expect(install(repo).status).toBe(0);
    expect(readFileSync(hookPathOf(repo), "utf8")).toContain("(shebang had no newline)");
    expect(install(repo, ["--uninstall"]).status).toBe(0);
    expect(readFileSync(hookPathOf(repo), "utf8")).toBe("#!/bin/sh");
  }, TIMEOUT);
});

// ----- finding 8: the transcript folder name matches Claude Code's -----------------------------------

describe("FR-010 the transcript folder name matches Claude Code's", () => {
  it("encodes a Windows-style root as Claude Code does (non-alphanumerics to '-', first character lower-cased)", async () => {
    const mod = (await import(pathToFileURL(join(SOURCE, "session-prepush.mjs")).href)) as { encodeProjectDir: (root: string) => string };
    expect(mod.encodeProjectDir("C:\\Users\\dev\\wxKanban")).toBe("c--Users-dev-wxKanban");
    expect(mod.encodeProjectDir("D:\\work\\my.app")).toBe("d--work-my-app");
    expect(mod.encodeProjectDir("/mnt/datadrive/AI_Development/wxperts/wxKanban")).toBe("-mnt-datadrive-AI-Development-wxperts-wxKanban");
  });
});
// [SCOPE 165 / T038] END

// [SCOPE 165 / T041] BEGIN — a hostile session id never becomes a transcript path (TC-FN-417-N1)
describe("T041: transcriptPath refuses a session id that is not a safe file name", () => {
  it("TC-FN-417-N1: a session id outside A-Za-z0-9_- or longer than 128 characters gives no transcript path", async () => {
    const mod = (await import(pathToFileURL(join(SOURCE, "session-prepush.mjs")).href)) as { transcriptPath: (root: string, sessionId: string) => string | null };
    expect(mod.transcriptPath("/work/app", "a/b")).toBeNull();
    expect(mod.transcriptPath("/work/app", "../../etc/passwd")).toBeNull();
    expect(mod.transcriptPath("/work/app", "x".repeat(129))).toBeNull();
    expect(mod.transcriptPath("/work/app", "")).toBeNull();
    // The boundary on the other side: 128 safe characters still give a path ending in that id.
    expect(mod.transcriptPath("/work/app", "x".repeat(128))).toMatch(new RegExp(`${"x".repeat(128)}\\.jsonl$`));
  });
});
// [SCOPE 165 / T041] END
