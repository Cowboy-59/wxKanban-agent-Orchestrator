/**
 * Spec 028 / T020 — `wxkanban-agent kit:configure` command handler.
 *
 * Writes the three hosted-MCP fields into `.wxai/project.json` (default) or
 * `.env` (when `--write-to=.env`). Token is never echoed in full to stdout.
 *
 * SPEC-143 T026: then stores the same project token on this machine for the agent-run forwarder
 * and installs the routing hooks (best effort; see setUpAgentRunForwarding).
 *
 * SPEC-143 T042: `agentRuns` is the project's send switch (--agent-runs / --no-agent-runs), kept as
 * `kit.agentRuns` in `.wxai/project.json`. Given without a token, only the switch is recorded.
 *
 * Exit codes:
 *   0 — write succeeded
 *   1 — runtime / I/O error
 *   2 — invalid args (malformed token, bad URL, etc.)
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { randomBytes } from "crypto";
import { spawnSync } from "child_process";
import { loadConfiguredTokenReader, type EsmImport } from "./kit-store-token";

// [SCOPE 095 / T004] Accept the real minted token format. generateApiToken() emits
// crypto.randomBytes(32).toString('base64url') → ~43 URL-safe chars with no prefix;
// the aspirational wxk_(live|test)_<64hex> form is kept for forward-compat. The prior
// regex accepted only the latter and so rejected every real token, breaking the
// documented `kit:configure` repair path.
const TOKEN_RE = /^(wxk_(live|test)_[a-f0-9]{64}|[A-Za-z0-9_-]{20,})$/;
const HOSTED_RE = /^https:\/\/.+/i;

export interface KitConfigureArgs {
  token: string;
  projectId: string;
  mcpUrl?: string;
  writeTo?: ".wxai" | ".env";
  projectRoot?: string;
  noSessionDefaults?: boolean;
  noRescueTokens?: boolean;
  /** SPEC-143 T042: true sends this project's agent runs, false does not; undefined leaves the switch as it is. */
  agentRuns?: boolean;
}

export interface KitConfigureResult {
  exitCode: 0 | 1 | 2;
  message: string;
  writtenTo: string | null;
}

// [SCOPE 143 / T041] BEGIN — a printed line shows at most the last 4 characters of a token (FR-033)
function maskToken(t: string): string {
  if (t.length <= 12) return "***";
  return `…${t.slice(-4)}`;
}
// [SCOPE 143 / T041] END

function atomicWriteJson(filePath: string, json: unknown): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(json, null, 2) + "\n", { encoding: "utf-8" });
  renameSync(tmp, filePath);
}

function mergeKitBlock(existing: unknown, block: { mcpBaseUrl: string; apiToken: string; projectId: string }): Record<string, unknown> {
  const base = existing && typeof existing === "object" ? { ...(existing as Record<string, unknown>) } : {};
  base.kit = { ...((base.kit as Record<string, unknown> | undefined) ?? {}), ...block };
  return base;
}

function writeToProjectJson(projectRoot: string, block: { mcpBaseUrl: string; apiToken: string; projectId: string }): string {
  const path = join(projectRoot, ".wxai", "project.json");
  const existing = existsSync(path) ? safeReadJson(path) : null;
  const next = mergeKitBlock(existing, block);
  atomicWriteJson(path, next);
  return path;
}

// [SCOPE 143 / T042] MODIFIED-BY — a leading BOM is not an error, as in _wxAI/routing/token-store.mjs
function safeReadJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf-8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

function writeToEnv(projectRoot: string, block: { mcpBaseUrl: string; apiToken: string; projectId: string }): string {
  const path = join(projectRoot, ".env");
  const existing = existsSync(path) ? readFileSync(path, "utf-8") : "";
  const lines = existing.split(/\r?\n/);
  const replace = (key: string, value: string): void => {
    const idx = lines.findIndex((l) => l.startsWith(`${key}=`));
    const entry = `${key}=${value}`;
    if (idx >= 0) lines[idx] = entry;
    else lines.push(entry);
  };
  replace("MCP_BASE_URL", block.mcpBaseUrl);
  replace("WXKANBAN_API_TOKEN", block.apiToken);
  replace("WXKANBAN_PROJECT_ID", block.projectId);
  // Atomic via tmp + rename
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, lines.filter((l, i) => i < lines.length - 1 || l !== "").join("\n") + "\n", "utf-8");
  renameSync(tmp, path);
  return path;
}

// [SCOPE 143 / T042] BEGIN — help lines for the project token and the send switch
// MODIFIED-BY: [SCOPE 143 / T043] — the ways to give the token, standard input first (FR-030)
/** Printed by `wxkanban-agent --help` and by `--help` after either command. */
export const KIT_TOKEN_HELP: readonly string[] = [
  "Project token and agent runs:",
  "  kit:configure --token-stdin    Set the project token, read from standard input (add --project-id <id> on a new project)",
  "  kit:configure                  At a terminal: asks for the token and shows nothing as you type",
  "  kit:configure --token <token>  Works too, but leaves the token in your shell history and in the process list",
  "  kit:store-token                Store the token this project already has on this machine, so its agent runs can be sent",
  "  kit:configure --no-agent-runs  Do not send this project's agent runs (they are still recorded in the local log)",
  "  kit:configure --agent-runs     Send them again",
];
// [SCOPE 143 / T042] END

// [SCOPE 143 / T042] BEGIN — the send switch: kit.agentRuns in .wxai/project.json, missing means runs are sent (D-0302)
/** `--agent-runs` / `--no-agent-runs` from parsed flags; `error` when both are given or a value is not true/false. */
export function agentRunsOption(flags: Record<string, unknown>): { value?: boolean; error?: string } {
  const read = (...keys: string[]): boolean | "bad" | undefined => {
    const raw = keys.map((k) => flags[k]).find((v) => v !== undefined);
    if (raw === undefined) return undefined;
    if (raw === true || raw === "true") return true;
    return raw === false || raw === "false" ? false : "bad";
  };
  const on = read("agent-runs", "agentRuns");
  const off = read("no-agent-runs", "noAgentRuns");
  if (on === "bad" || off === "bad") return { error: "kit:configure: --agent-runs and --no-agent-runs take no value." };
  if (on !== undefined && off !== undefined) return { error: "kit:configure: give --agent-runs or --no-agent-runs, not both." };
  if (on !== undefined) return { value: on };
  return off !== undefined ? { value: !off } : {};
}

/** Record the switch and nothing else. A settings file that is not valid JSON is refused, never replaced. */
function writeAgentRunsSwitch(projectRoot: string, agentRuns: boolean): string {
  const path = join(projectRoot, ".wxai", "project.json");
  let existing: unknown = null;
  if (existsSync(path)) {
    try {
      existing = JSON.parse(readFileSync(path, "utf-8").replace(/^\uFEFF/, ""));
    } catch {
      throw new Error(`${path} is not valid JSON; repair it, then set the switch again`);
    }
  }
  const base = existing && typeof existing === "object" ? (existing as Record<string, unknown>) : {};
  atomicWriteJson(path, { ...base, kit: { ...((base.kit as Record<string, unknown> | undefined) ?? {}), agentRuns } });
  return path;
}

/**
 * The refusal line when `.wxai/project.json` is there but cannot be read as JSON; null when it is fine.
 * The send switch in such a file is unknown, so no token may be written or stored.
 */
function unreadableSettings(projectRoot: string): string | null {
  const path = join(projectRoot, ".wxai", "project.json");
  if (!existsSync(path)) return null;
  try {
    JSON.parse(readFileSync(path, "utf-8").replace(/^\uFEFF/, ""));
    return null;
  } catch {
    return `kit:configure: ${path} is not valid JSON; repair it, then run kit:configure again`;
  }
}

function agentRunsOff(projectRoot: string): boolean {
  const settings = safeReadJson(join(projectRoot, ".wxai", "project.json")) as { kit?: { agentRuns?: unknown } } | null;
  return settings?.kit?.agentRuns === false;
}

/** kit:configure with the switch and no token: records the switch, asks for no token, touches nothing else. */
export function handleAgentRunsSwitch(projectRoot: string, agentRuns: boolean): KitConfigureResult {
  try {
    const written = writeAgentRunsSwitch(projectRoot, agentRuns);
    const line = agentRuns
      ? "  agent runs: sent for this project; if this machine has no token yet, run wxkanban-agent kit:store-token"
      : "  agent runs: not sent for this project (they are still recorded in the local log)";
    return { exitCode: 0, writtenTo: written, message: `kit:configure: recorded the send switch in ${written}\n${line}` };
  } catch (err) {
    return { exitCode: 1, writtenTo: null, message: `kit:configure: write failed — ${(err as Error).message}` };
  }
}
// [SCOPE 143 / T042] END

// [SCOPE 143 / T043] BEGIN — the project id the folder already holds, so giving a new token needs no id (FR-030)
/**
 * The project id this folder already has, for a kit:configure without --project-id; null when it has none.
 */
export async function configuredProjectId(projectRoot: string, importEsm?: EsmImport): Promise<string | null> {
  try {
    return (await loadConfiguredTokenReader(projectRoot, importEsm))?.readConfiguredProjectId(projectRoot) ?? null;
  } catch {
    return null; // the handler then asks for --project-id
  }
}
// [SCOPE 143 / T043] END

// [SCOPE 143 / T042] BEGIN — say when another place holds a different token that is read first (FR-029 order)
/**
 * After a token was written: read the configured token back through the kit's one reader. A different
 * token there means an earlier place in the read order still holds an old one, which every later kit
 * command would use. Returns one line naming that place, never a token; null when all is well.
 */
export async function otherTokenReadFirst(
  { projectRoot, token, env, importEsm }: { projectRoot: string; token: string; env?: NodeJS.ProcessEnv; importEsm?: EsmImport },
): Promise<string | null> {
  try {
    const reader = await loadConfiguredTokenReader(projectRoot, importEsm);
    if (!reader) return null;
    const found = reader.readConfiguredToken(projectRoot, env ? { env } : {});
    return found.token && found.token !== token
      ? `  note: ${found.source} holds another token and is read before this one; change it there too`
      : null;
  } catch {
    return null; // a note only: never fails kit:configure
  }
}
// [SCOPE 143 / T042] END

// [SCOPE 143 / T026] BEGIN — store the agent-run token on this machine and install the routing hooks (FR-018)
// MODIFIED-BY: [SCOPE 143 / T042] — the send switch off stores no token; the hooks are still installed
/**
 * After the config is written: hand the same project API token to `_wxAI/routing/token-store.mjs`
 * (stdin, never argv) so the agent-run forwarder can send runs from this machine, and run
 * `_wxAI/routing/install.mjs` (an idempotent hook merge). Both are best effort: a project without
 * the routing kit, or a failure here, never fails kit:configure. The lines returned never carry
 * the token.
 */
export function setUpAgentRunForwarding(projectRoot: string, projectId: string, token: string): string[] {
  const routing = join(projectRoot, "_wxAI", "routing");
  const store = join(routing, "token-store.mjs");
  const install = join(routing, "install.mjs");
  if (!existsSync(store) || !existsSync(install)) return [];
  const lines: string[] = [];
  if (agentRunsOff(projectRoot)) {
    lines.push("  agent runs: not sent for this project");
  } else {
    const saved = spawnSync(process.execPath, [store, "--save", "--project", projectId, "--root", projectRoot], {
      input: token,
      encoding: "utf-8",
      windowsHide: true,
      timeout: 15_000,
    });
    lines.push(
      saved.status === 0
        ? "  agent runs: project token stored on this machine (~/.wxai/agentrun-tokens.json)"
        : `  agent runs: token NOT stored — ${(saved.stderr || saved.error?.message || "unknown error").trim()}`,
    );
  }
  const hooked = spawnSync(process.execPath, [install, "--root", projectRoot], { encoding: "utf-8", windowsHide: true, timeout: 15_000 });
  lines.push(
    hooked.status === 0
      ? `  routing hooks: ${(hooked.stdout || "installed").trim()}`
      : `  routing hooks: NOT installed — ${(hooked.stderr || hooked.error?.message || "unknown error").trim()}`,
  );
  return lines;
}
// [SCOPE 143 / T026] END

// [SCOPE 143 / T027] BEGIN — kit session defaults on init (FR-020)
/**
 * Best effort, never fatal: set CLAUDE_CODE_DISABLE_1M_CONTEXT and model in the owner's
 * `.claude/settings.json`, but only where FR-020's installer finds both unset (project, project
 * settings.local.json, or the owner's own `~/.claude/settings.json`). Skipped entirely when the
 * project has no `_wxAI/kit/` (older kit) or `--no-session-defaults` was passed.
 */
export function setUpSessionDefaults(projectRoot: string, skip: boolean): string[] {
  if (skip) return ["  session defaults: skipped (--no-session-defaults)"];
  const installer = join(projectRoot, "_wxAI", "kit", "install-session-defaults.mjs");
  if (!existsSync(installer)) return [];
  const result = spawnSync(process.execPath, [installer, "--root", projectRoot], { encoding: "utf-8", windowsHide: true, timeout: 15_000 });
  if (result.status !== 0) {
    return [`  session defaults: NOT set — ${(result.stderr || result.error?.message || "unknown error").trim()}`];
  }
  return (result.stdout || "").trim().split(/\r?\n/).map((l) => `  ${l}`);
}
// [SCOPE 143 / T027] END

// [SCOPE 153 / T006] BEGIN — adds the rescue-tokens global installer alongside setUpSessionDefaults
/**
 * Runs `_wxAI/kit/install-rescue-tokens.mjs --root <projectRoot>` (best effort, never fatal to
 * kit:configure). Installs the rescue-tokens skill + its SessionStart hook into the operator's
 * global `~/.claude/` profile. Skipped entirely when the project has no `_wxAI/kit/` installer
 * (older kit) or `--no-rescue-tokens` was passed.
 */
export function setUpRescueTokens(projectRoot: string, skip: boolean): string[] {
  if (skip) return ["  rescue-tokens: skipped (--no-rescue-tokens)"];
  const installer = join(projectRoot, "_wxAI", "kit", "install-rescue-tokens.mjs");
  if (!existsSync(installer)) return [];
  const result = spawnSync(process.execPath, [installer, "--root", projectRoot], { encoding: "utf-8", windowsHide: true, timeout: 15_000 });
  if (result.status !== 0) {
    return [`  rescue-tokens: NOT set — ${(result.stderr || result.error?.message || "unknown error").trim()}`];
  }
  return (result.stdout || "").trim().split(/\r?\n/).map((l) => `  ${l}`);
}
// [SCOPE 153 / T006] END

// [SCOPE 093 / T012] BEGIN — register the Context Engine hooks on a kit install (FR-015)
/** Best effort, never fatal. A project whose kit has no `_wxAI/engine/` gets no line. */
export function setUpContextEngine(projectRoot: string): string[] {
  const installer = join(projectRoot, "_wxAI", "engine", "install-hook.mjs");
  if (!existsSync(installer)) return [];
  const result = spawnSync(process.execPath, [installer, "--root", projectRoot], { encoding: "utf-8", windowsHide: true, timeout: 15_000 });
  if (result.status !== 0) {
    return [`  context engine: NOT installed — ${(result.stderr || result.error?.message || "unknown error").trim()}`];
  }
  return [`  context engine: ${(result.stdout || "installed").trim()}`];
}
// [SCOPE 093 / T012] END

export function handleKitConfigureCommand(args: KitConfigureArgs): KitConfigureResult {
  const mcpUrl = args.mcpUrl ?? "https://mcp.wxperts.com";
  const projectRoot = args.projectRoot ?? process.cwd();

  // [SCOPE 143 / T042] MODIFIED-BY — the send switch on its own needs no token
  if (args.agentRuns !== undefined && !args.token) return handleAgentRunsSwitch(projectRoot, args.agentRuns);

  // [SCOPE 143 / T043] MODIFIED-BY — no token given: one line naming the way in that leaves no trace (FR-030)
  if (!args.token) {
    return {
      exitCode: 2,
      writtenTo: null,
      message: "kit:configure: no token given; put it on standard input: wxkanban-agent kit:configure --token-stdin --project-id <project id> < <file with the token>",
    };
  }
  if (!TOKEN_RE.test(args.token)) {
    return {
      exitCode: 2,
      writtenTo: null,
      // [SCOPE 141 / T027] The old "Admin → Projects → API tokens" screen no longer exists.
      message: `kit:configure: token does not look like a wxKanban API token — expected the token shown when you download the kit (web app → your project → Kit tab → Generate Kit, then Download Kit) (got ${maskToken(args.token)}).`,
    };
  }
  if (!HOSTED_RE.test(mcpUrl)) {
    return {
      exitCode: 2,
      writtenTo: null,
      message: `kit:configure: --mcp-url must start with https:// (got ${mcpUrl}).`,
    };
  }
  if (!args.projectId || args.projectId.length < 8) {
    return {
      exitCode: 2,
      writtenTo: null,
      message: `kit:configure: --project-id is required and must look like a UUID.`,
    };
  }

  // [SCOPE 143 / T042] MODIFIED-BY — refuse before any write, for both --write-to targets (FR-029)
  const unreadable = unreadableSettings(projectRoot);
  if (unreadable) return { exitCode: 1, writtenTo: null, message: unreadable };

  const block = { mcpBaseUrl: mcpUrl, apiToken: args.token, projectId: args.projectId };
  const target = args.writeTo ?? ".wxai";

  try {
    const written = target === ".env" ? writeToEnv(projectRoot, block) : writeToProjectJson(projectRoot, block);
    // [SCOPE 143 / T042] MODIFIED-BY — record the send switch before anything is stored
    if (args.agentRuns !== undefined) writeAgentRunsSwitch(projectRoot, args.agentRuns);
    // [SCOPE 143 / T026] the agent-run forwarder's token and hooks (best effort, never fatal)
    const forwarding = setUpAgentRunForwarding(projectRoot, block.projectId, block.apiToken);
    // [SCOPE 143 / T027] the kit's session defaults (best effort, never fatal)
    const sessionDefaults = setUpSessionDefaults(projectRoot, args.noSessionDefaults === true);
    // [SCOPE 153 / T006] MODIFIED-BY — best-effort, never fatal to kit:configure
    const rescueTokens = setUpRescueTokens(projectRoot, args.noRescueTokens === true);
    // [SCOPE 093 / T012] MODIFIED-BY — after the other hook installers, so the engine's entries stay last
    const contextEngine = setUpContextEngine(projectRoot);
    const extraLines = [...forwarding, ...sessionDefaults, ...rescueTokens, ...contextEngine];
    return {
      exitCode: 0,
      writtenTo: written,
      message:
        `kit:configure: wrote hosted-MCP config to ${written}\n` +
        `  mcpBaseUrl: ${block.mcpBaseUrl}\n` +
        `  projectId:  ${block.projectId}\n` +
        `  apiToken:   ${maskToken(block.apiToken)}` +
        (extraLines.length ? `\n${extraLines.join("\n")}` : ""),
    };
  } catch (err) {
    return {
      exitCode: 1,
      writtenTo: null,
      message: `kit:configure: write failed — ${(err as Error).message}`,
    };
  }
}
