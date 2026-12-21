import { spawnSync } from "child_process";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { basename, isAbsolute, join } from "path";

// [SCOPE 167 / T005] BEGIN — editor-CLI resolver: reads .wxai/editor.json first (FR-002)
// MODIFIED-BY: [SCOPE 174 / T001] — probe list moved to editorCliCandidates (same order, same commands)
// Order: WXKANBAN_CODE_BIN override; the editor descriptor the extension writes on
// activation (.wxai/editor.json, cliPath then cliDir); the wxperts Fork Pin CLI (rscode, the
// applicationName in the fork's port/product.json); then the VS Code list. Windows
// keeps the shell-launched launcher. Returns the launch command, whether it needs a
// shell, and the detected CLI name so install and help text can name it.
const FORK_CLI = "rscode";

function editorDescriptorPaths(): { cliPath: string | null; cliDir: string | null } {
  try {
    const parsed = JSON.parse(readFileSync(join(process.cwd(), ".wxai", "editor.json"), "utf8")) as { cliPath?: unknown; cliDir?: unknown };
    return {
      cliPath: typeof parsed.cliPath === "string" && parsed.cliPath.length > 0 ? parsed.cliPath : null,
      cliDir: typeof parsed.cliDir === "string" && parsed.cliDir.length > 0 ? parsed.cliDir : null,
    };
  } catch {
    return { cliPath: null, cliDir: null }; // no descriptor yet (or unreadable): fall through to probing
  }
}

function cliResponds(cmd: string): boolean {
  try {
    const probe = spawnSync(cmd, ["--version"], { stdio: "ignore", timeout: 3000, windowsHide: true });
    return !probe.error && probe.status === 0;
  } catch {
    return false;
  }
}

function resolveCodeCli(): { cmd: string; shell: boolean; name: string } {
  if (process.env.WXKANBAN_CODE_BIN) {
    const override = process.env.WXKANBAN_CODE_BIN;
    return { cmd: override, shell: process.platform === "win32", name: basename(override) };
  }
  // Only an absolute path from the descriptor is trusted: .wxai/editor.json is machine-local and gitignored.
  const desc = editorDescriptorPaths();
  if (desc.cliPath && isAbsolute(desc.cliPath) && cliResponds(desc.cliPath)) {
    return { cmd: desc.cliPath, shell: process.platform === "win32", name: basename(desc.cliPath) };
  }
  if (process.platform === "win32") return { cmd: "code.cmd", shell: true, name: "code" };
  // cliPath was probed above, so the shared list is asked for cliDir and PATH names only.
  for (const cmd of editorCliCandidates({ cliPath: null, cliDir: desc.cliDir })) {
    if (cliResponds(cmd)) return { cmd, shell: false, name: basename(cmd) };
  }
  return { cmd: "code", shell: false, name: "code" }; // best-effort; the spawn error handler swallows ENOENT
}
// [SCOPE 167 / T005] END

// [SCOPE 174 / T001] BEGIN — editorCliCandidates: the resolver's probe order as a pure list (pinned by tests)
// Order after the WXKANBAN_CODE_BIN override and the win32 launcher: descriptor cliPath (when absolute), then the
// running editor's own bin folder (fork name first, then code), then PATH names, then the fixed install locations.
// The own bin folder is probed before any PATH name, so a fork on PATH cannot take over a stable install.
// scripts/lib/sideload-text.mjs keeps the same order for release.mjs; scripts/lib/editor-cli-order.json pins both.
export function editorCliCandidates(desc: { cliPath: string | null; cliDir: string | null }): string[] {
  const dir = desc.cliDir;
  return [
    ...(desc.cliPath && isAbsolute(desc.cliPath) ? [desc.cliPath] : []),
    ...(dir ? [join(dir, FORK_CLI), join(dir, "code")] : []),
    FORK_CLI,
    "code",
    "/usr/local/bin/code",
    "/opt/homebrew/bin/code",
    "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
    "/Applications/VSCodium.app/Contents/Resources/app/bin/codium",
  ];
}
// [SCOPE 174 / T001] END

// [SCOPE 167 / T006] BEGIN — emitCockpitRefresh: signal file, no editor URL ping (replaces 042/T021)
// After dbpush or implement changes the project's remaining work, the agent touches
// .wxai/cockpit-refresh. The Dev Cockpit watches that file and re-queries MCP within
// 2 s in both VS Code and the Fork Pin (SPEC-167 FR-003). No editor URL is pinged.
//
// Fire-and-forget: every failure is swallowed, so emitting a refresh must NEVER affect
// the exit status of the command that triggered it. Set WXKANBAN_NO_COCKPIT_REFRESH=1
// to disable.
export function emitCockpitRefresh(): void {
  if (process.env.WXKANBAN_NO_COCKPIT_REFRESH) return;
  try {
    const dir = join(process.cwd(), ".wxai");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "cockpit-refresh");
    // Rewrite the content every time: a content write is reported as a change by every watcher
    // backend, where an mtime-only touch is not always reported (review finding, 2026-12-20).
    writeFileSync(file, `${new Date().toISOString()}\n`, "utf8");
  } catch {
    /* best-effort only */
  }
}
// [SCOPE 167 / T006] END

// [SCOPE 042 / T038] BEGIN — ensureCockpitUpToDate (opportunistic self-heal)
// [SCOPE 167 / T005] MODIFIED-BY — manual-install text names the CLI the resolver detected (FR-002)
// MODIFIED-BY: SCOPE-086 — Marketplace-only. The Dev Cockpit is published to the
// public VS Code Marketplace (`wxperts.wxkanban-dev-cockpit`) and the kit no
// longer bundles or ships a `.vsix`. Install and UPDATE both come from the
// Marketplace: a gallery-managed copy auto-updates itself, so the orchestrator's
// only job is the first install when the extension is absent. There is no bundled
// artifact, no fallback, and no source override — install is always by gallery ID.
//
// Same best-effort contract as emitCockpitRefresh: `code` may be absent, no
// window may be open, or the consumer may not use VS Code — every failure is
// swallowed and MUST NOT affect the triggering command's exit status. Throttled
// to once per process. Disabled by WXKANBAN_NO_COCKPIT_REFRESH or the dedicated
// WXKANBAN_NO_COCKPIT_UPDATE.
const COCKPIT_EXTENSION_ID = "wxperts.wxkanban-dev-cockpit";
let cockpitUpdateChecked = false;

// Is the cockpit already installed? Reads `code --list-extensions`. Returns true
// / false, or null when `code` is unavailable (can't tell — and can't install).
function isCockpitInstalled(): boolean | null {
  const { cmd, shell } = resolveCodeCli();
  const res = shell
    ? spawnSync(`${cmd} --list-extensions`, { encoding: "utf8", shell: true, timeout: 15000, windowsHide: true })
    : spawnSync(cmd, ["--list-extensions"], { encoding: "utf8", shell: false, timeout: 15000, windowsHide: true });
  if (res.error || res.status !== 0 || typeof res.stdout !== "string") return null;
  return res.stdout.split(/\r?\n/).some((line) => line.trim().toLowerCase() === COCKPIT_EXTENSION_ID);
}

export function ensureCockpitUpToDate(): void {
  if (cockpitUpdateChecked) return; // once per process
  cockpitUpdateChecked = true;
  if (process.env.WXKANBAN_NO_COCKPIT_REFRESH || process.env.WXKANBAN_NO_COCKPIT_UPDATE) return;
  try {
    // Already installed → nothing to do. A gallery-managed copy auto-updates
    // itself through VS Code, so there is no version to chase here. Return before
    // spawning an install so the common case stays cost-free.
    if (isCockpitInstalled() === true) return;

    // Not installed (or `code` unavailable) → install from the Marketplace. Make
    // it VISIBLE — a silently-missing cockpit is how a developer never discovers
    // the tool exists.
    console.error(`[cockpit] installing Dev Cockpit from the VS Code Marketplace (${COCKPIT_EXTENSION_ID})…`);

    if (!installCockpitFromGallery()) {
      // SCOPE-086 FR-002: the auto-install could not run (no `code` on PATH or the
      // gallery is unreachable). Never leave the customer with a silently-missing
      // cockpit — print an actionable, copy-pasteable manual path.
      // SPEC-167 FR-002: name the CLI this run detected, not a fixed one.
      const { name: cliName } = resolveCodeCli();
      console.error(
        [
          "[cockpit] Could not auto-install the Dev Cockpit from the Marketplace. Install it manually:",
          '  • Editor: Extensions panel → search "wxKanban Dev Cockpit" → Install',
          `  • Or CLI:  ${cliName} --install-extension ${COCKPIT_EXTENSION_ID}`,
          `  If '${cliName}' is not found, add it to PATH — Ctrl/Cmd+Shift+P →`,
          `  "Shell Command: Install '${cliName}' command in PATH".`,
        ].join("\n"),
      );
    }
  } catch {
    /* best-effort only — never affect the caller's exit status */
  }
}
// [SCOPE 042 / T038] END

// [SCOPE 086 / T001] BEGIN — Marketplace-only cockpit install
// Install (or reinstall/repair) the cockpit by Marketplace extension ID so the
// resulting copy is gallery-managed and auto-updates. BLOCKING (spawnSync) — it
// runs only on the rare path where the extension is absent, never in the
// steady-state no-op case, so the brief block is acceptable. Returns true when
// the install command reported success.
function installCockpitFromGallery(): boolean {
  const { cmd, shell } = resolveCodeCli();
  const INSTALL_TIMEOUT_MS = 120000;
  const res = shell
    ? spawnSync(`${cmd} --install-extension ${COCKPIT_EXTENSION_ID} --force`, {
        stdio: "ignore",
        shell: true,
        timeout: INSTALL_TIMEOUT_MS,
        windowsHide: true,
      })
    : spawnSync(cmd, ["--install-extension", COCKPIT_EXTENSION_ID, "--force"], {
        stdio: "ignore",
        shell: false,
        timeout: INSTALL_TIMEOUT_MS,
        windowsHide: true,
      });
  return !res.error && res.status === 0;
}
// [SCOPE 086 / T001] END
