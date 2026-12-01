/**
 * SPEC-159 T026b (FR-100) — one git worktree per scope. Real git against a temp repo: two scopes get
 * two trees, a scope cannot be opened twice, a clean branch merges back, a conflict aborts and is
 * named, an unmerged branch is kept, and a crash leftover is cleaned.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { WorktreeService } from "../../apps/remote-bridge/src/autopilot-worktree";

// [SCOPE 159 / T026] BEGIN — worktree service tests
const G = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
const git = (cwd: string, ...a: string[]): string => execFileSync("git", [...G, ...a], { cwd, encoding: "utf-8" }).trim();

let base: string;
let repo: string;
let svc: WorktreeService;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "wt-"));
  repo = join(base, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "a.txt"), "one\n");
  writeFileSync(join(repo, "b.txt"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  svc = new WorktreeService(repo, { worktreesDir: join(base, "trees") });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const read = (p: string): string => readFileSync(p, "utf-8").split("\r\n").join("\n");
const commitIn = (path: string, file: string, text: string): void => {
  writeFileSync(join(path, file), text);
  git(path, "add", file);
  git(path, "commit", "-q", "-m", `edit ${file}`);
};

describe("FR-100 worktree per scope", () => {
  it("gives two scopes two separate trees, each on its own branch", () => {
    const a = svc.create("154");
    const b = svc.create("159");
    expect(a.path).not.toBe(b.path);
    expect(existsSync(join(a.path, "a.txt"))).toBe(true);
    expect(git(a.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("autopilot/scope-154");
    expect(git(b.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("autopilot/scope-159");
    expect(svc.openScopes.sort()).toEqual(["154", "159"]);
  });

  it("refuses to open the same scope twice, and a bad scope number", () => {
    svc.create("154");
    expect(() => svc.create("154")).toThrow(/already has a worktree open/);
    expect(() => svc.create("../x")).toThrow(/Not a scope number/);
  });

  it("a second service cannot take a tree that is already there", () => {
    const wt = svc.create("154");
    const other = new WorktreeService(repo, { worktreesDir: join(base, "trees") });
    expect(() => other.create("154")).toThrow(/already exists/);
    expect(existsSync(wt.path)).toBe(true);
  });

  it("merges a clean branch back and removes the tree and the branch", () => {
    const wt = svc.create("154");
    commitIn(wt.path, "a.txt", "scope 154\n");
    expect(svc.merge("154")).toEqual({ status: "merged" });
    expect(read(join(repo, "a.txt"))).toBe("scope 154\n");
    expect(svc.remove("154")).toBe(true);
    expect(existsSync(wt.path)).toBe(false);
    expect(svc.openScopes).toEqual([]);
  });

  it("says nothing to merge when the scope changed nothing", () => {
    svc.create("154");
    expect(svc.merge("154")).toEqual({ status: "nothing" });
  });

  it("two scopes touching different files both merge", () => {
    const a = svc.create("154");
    const b = svc.create("159");
    commitIn(a.path, "a.txt", "from 154\n");
    commitIn(b.path, "b.txt", "from 159\n");
    expect(svc.merge("154").status).toBe("merged");
    expect(svc.merge("159").status).toBe("merged");
    expect(read(join(repo, "a.txt"))).toBe("from 154\n");
    expect(read(join(repo, "b.txt"))).toBe("from 159\n");
  });

  it("a conflict aborts the merge, names the file, and keeps the branch", () => {
    const a = svc.create("154");
    const b = svc.create("159");
    commitIn(a.path, "a.txt", "from 154\n");
    commitIn(b.path, "a.txt", "from 159\n");
    expect(svc.merge("154").status).toBe("merged");
    const out = svc.merge("159");
    expect(out.status).toBe("conflict");
    if (out.status === "conflict") expect(out.files).toEqual(["a.txt"]);
    expect(git(repo, "status", "--porcelain")).toBe(""); // no half-merge left
    expect(read(join(repo, "a.txt"))).toBe("from 154\n");
    expect(svc.remove("159")).toBe(false); // unmerged: branch kept
    expect(git(repo, "branch", "--list", "autopilot/scope-159")).toContain("autopilot/scope-159");
  }, 30_000); // ~20 real git calls; slow process start on this host

  it("does not merge into a main tree that moved to another branch", () => {
    const wt = svc.create("154");
    commitIn(wt.path, "a.txt", "x\n");
    git(repo, "checkout", "-q", "-b", "other");
    expect(svc.merge("154").status).toBe("failed");
  });

  it("cleans a folder a crashed run left, and keeps its branch", () => {
    const wt = svc.create("154");
    commitIn(wt.path, "a.txt", "crash work\n");
    const fresh = new WorktreeService(repo, { worktreesDir: join(base, "trees") }); // the next run
    expect(fresh.cleanLeftovers()).toEqual(["154"]);
    expect(existsSync(wt.path)).toBe(false);
    expect(git(repo, "branch", "--list", "autopilot/scope-154")).toContain("autopilot/scope-154");
  });
});
// [SCOPE 159 / T026] END
