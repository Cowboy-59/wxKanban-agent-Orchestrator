import { spawnSync } from "child_process";
import { existsSync, readdirSync, rmSync } from "fs";
import { basename, dirname, join } from "path";
import { acquireWorktreeLock, type WorktreeLock } from "./agent-mode";

// [SCOPE 159 / T026] BEGIN — One git worktree per scope: create, lock, merge back, remove (FR-100)
//
// Parallel Autopilot (SPEC-159 FR-100) works up to NN scopes at once. Two sessions editing one
// working tree surface later as a confusing diff, so each scope gets its OWN worktree on its own
// branch, and the Manager merges the branch back when the scope ends. A scope's task helpers share
// that scope's worktree (T026e); a worktree is never shared between scopes.
//
// The one-agent-per-tree lock (agent-mode.ts acquireWorktreeLock) is keyed by the tree's root, so
// it becomes one-per-worktree when taken on the worktree's path. It admits a second taker with the
// SAME pid, and every Worker of one bridge shares a pid, so this service also keeps its own
// in-process list and refuses a scope that is already open.
//
// This service never pushes. It runs git only inside the Autopilot run the owner approved with "go",
// and only: rev-parse, rev-list, worktree add / remove / prune, merge, merge --abort, branch -d / -D,
// diff --name-only. A merge conflict is never resolved here: the merge is aborted, the files are
// named, and the caller parks the scope and posts them (FR-100).

export interface GitResult {
  ok: boolean;
  out: string;
  err: string;
}

/** Runs git with these arguments in this directory. A test seam; the default runs the real git. */
export type GitRunner = (args: readonly string[], cwd: string) => GitResult;

export const realGit: GitRunner = (args, cwd) => {
  const r = spawnSync("git", [...args], { cwd, encoding: "utf-8", windowsHide: true });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};

export interface ScopeWorktree {
  /** The scope number, digits as the devplan gives them. */
  scope: string;
  /** Absolute path of the worktree. Run the scope's session here. */
  path: string;
  /** The branch the worktree is on. */
  branch: string;
  /** The branch the worktree was cut from, and the merge goes back into. */
  base: string;
}

export type MergeOutcome =
  | { status: "merged" }
  | { status: "nothing" }
  | { status: "conflict"; files: string[]; error: string }
  | { status: "failed"; error: string };

export interface WorktreeServiceOptions {
  git?: GitRunner;
  /** Where the scope worktrees live. Default: a sibling folder of the repo, outside the synced tree. */
  worktreesDir?: string;
  /** Test seam for the per-tree lock. */
  lock?: (treeRoot: string, owner: string) => WorktreeLock;
}

const SCOPE_NUM = /^\d{1,6}$/;

export class WorktreeService {
  private readonly git: GitRunner;
  private readonly dir: string;
  private readonly lock: (treeRoot: string, owner: string) => WorktreeLock;
  private readonly open = new Map<string, { wt: ScopeWorktree; lock: WorktreeLock }>();

  constructor(private readonly repoRoot: string, opts: WorktreeServiceOptions = {}) {
    this.git = opts.git ?? realGit;
    this.dir = opts.worktreesDir ?? join(dirname(repoRoot), `${basename(repoRoot)}-autopilot-worktrees`);
    this.lock = opts.lock ?? ((root, owner) => acquireWorktreeLock(root, owner));
  }

  /** The scopes with a worktree open right now. */
  get openScopes(): string[] {
    return [...this.open.keys()];
  }

  /** The open worktree for a scope, or undefined. */
  get(scope: string): ScopeWorktree | undefined {
    return this.open.get(scope)?.wt;
  }

  /**
   * Cut a new worktree for this scope from the repo's current branch and take its lock.
   * Throws when the scope already has one open, the path is already there, or git refuses.
   */
  create(scope: string): ScopeWorktree {
    if (!SCOPE_NUM.test(scope)) throw new Error(`Not a scope number: "${scope}".`);
    if (this.open.has(scope)) throw new Error(`SCOPE-${scope} already has a worktree open. One worktree per scope (SPEC-159 FR-100).`);
    const path = join(this.dir, `scope-${scope}`);
    const branch = `autopilot/scope-${scope}`;
    if (existsSync(path)) throw new Error(`${path} already exists. Run cleanLeftovers() or remove it before starting SCOPE-${scope}.`);
    const base = this.git(["rev-parse", "--abbrev-ref", "HEAD"], this.repoRoot);
    if (!base.ok || !base.out || base.out === "HEAD") {
      throw new Error(`Cannot start SCOPE-${scope}: the repo is not on a branch (${base.err || "detached HEAD"}).`);
    }
    const add = this.git(["worktree", "add", "-b", branch, path, "HEAD"], this.repoRoot);
    if (!add.ok) throw new Error(`git worktree add failed for SCOPE-${scope}: ${add.err}`);
    let lock: WorktreeLock;
    try {
      lock = this.lock(path, `autopilot scope-${scope}`);
    } catch (err) {
      this.git(["worktree", "remove", "--force", path], this.repoRoot);
      this.git(["branch", "-D", branch], this.repoRoot);
      throw err;
    }
    const wt: ScopeWorktree = { scope, path, branch, base: base.out };
    this.open.set(scope, { wt, lock });
    return wt;
  }

  /**
   * Commit what the scope's Worker left in its worktree, on the scope's branch. Workers cannot run
   * git commit (their hook denies it), so the Manager does it at scope end, before merge(). The
   * unit-result folder and the tree's own lock file are left out. Returns true when a commit was made, false when nothing changed.
   */
  commitAll(scope: string, message: string): boolean {
    const held = this.open.get(scope);
    if (!held) return false;
    const { path } = held.wt;
    this.git(["add", "-A", "--", ".", ":(exclude)docs/autopilot-unit-results", ":(exclude).wxai/remote-session.lock"], path);
    const dirty = this.git(["diff", "--cached", "--quiet"], path);
    if (dirty.ok) return false; // exit 0 = nothing staged
    const c = this.git(["-c", "user.name=wxKanban Autopilot", "-c", "user.email=autopilot@localhost", "-c", "commit.gpgsign=false", "commit", "-q", "-m", message], path);
    return c.ok;
  }

  /**
   * Merge the scope's branch back into the branch it was cut from, in the main tree. Nothing to
   * merge is not an error. A conflict aborts the merge, names the files, and leaves the worktree
   * and branch in place for the owner. Never resolves a conflict.
   */
  merge(scope: string): MergeOutcome {
    const held = this.open.get(scope);
    if (!held) return { status: "failed", error: `SCOPE-${scope} has no open worktree.` };
    const { wt } = held;
    const ahead = this.git(["rev-list", "--count", `${wt.base}..${wt.branch}`], this.repoRoot);
    if (ahead.ok && ahead.out === "0") return { status: "nothing" };
    const cur = this.git(["rev-parse", "--abbrev-ref", "HEAD"], this.repoRoot);
    if (!cur.ok || cur.out !== wt.base) {
      return { status: "failed", error: `The main tree is on "${cur.out}", not "${wt.base}". Not merging SCOPE-${scope}.` };
    }
    const merged = this.git(["merge", "--no-ff", "-m", `autopilot: merge SCOPE-${scope}`, wt.branch], this.repoRoot);
    if (merged.ok) return { status: "merged" };
    const conflicted = this.git(["diff", "--name-only", "--diff-filter=U"], this.repoRoot);
    const files = conflicted.ok && conflicted.out ? conflicted.out.split("\n").map((f) => f.trim()).filter(Boolean) : [];
    this.git(["merge", "--abort"], this.repoRoot);
    const error = merged.err || merged.out;
    return files.length > 0 ? { status: "conflict", files, error } : { status: "failed", error };
  }

  /**
   * Release the lock and remove the worktree. The branch is deleted only when fully merged; an
   * unmerged branch (after a conflict, a park or a failure) is kept so no work is lost.
   * Returns true when the branch was deleted.
   */
  remove(scope: string): boolean {
    const held = this.open.get(scope);
    if (!held) return false;
    held.lock.release();
    this.open.delete(scope);
    this.git(["worktree", "remove", "--force", held.wt.path], this.repoRoot);
    this.git(["worktree", "prune"], this.repoRoot);
    return this.git(["branch", "-d", held.wt.branch], this.repoRoot).ok;
  }

  /**
   * At the start of a run: remove worktree folders a crashed run left behind (any this service
   * does not hold open). Branches are never deleted here, so a crashed scope's committed work
   * survives. Returns the scope numbers cleaned.
   */
  cleanLeftovers(): string[] {
    const cleaned: string[] = [];
    if (!existsSync(this.dir)) return cleaned;
    for (const name of readdirSync(this.dir)) {
      const m = /^scope-(\d{1,6})$/.exec(name);
      if (!m || this.open.has(m[1])) continue;
      const path = join(this.dir, name);
      this.git(["worktree", "remove", "--force", path], this.repoRoot);
      if (existsSync(path)) rmSync(path, { recursive: true, force: true });
      cleaned.push(m[1]);
    }
    this.git(["worktree", "prune"], this.repoRoot);
    return cleaned;
  }
}
// [SCOPE 159 / T026] END
