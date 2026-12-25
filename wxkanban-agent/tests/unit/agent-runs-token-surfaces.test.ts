// SPEC-143 T041 (FR-033): kit:configure, kit:status, the session hook and the upgrade never print a token.

import { spawnSync } from "child_process";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleKitConfigureCommand } from "../../core/orchestrator/command-handlers/kit-configure";
import { handleKitStatusCommand } from "../../core/orchestrator/command-handlers/kit-status";
import { createUpgradeSandbox, type UpgradeSandbox } from "../helpers/kit-upgrade-sandbox";

const TOKEN = "wxk_test_0123456789abcdefTAIL";
const PROJECT = "0192f0a8-1111-7000-8000-000000000001";

// [SCOPE 143 / T041] BEGIN — a test token's first 12 characters are in no surface's output (FR-033)
describe("no printed line holds a token (T041, FR-033)", () => {
  let box: UpgradeSandbox;
  const saved: Record<string, string | undefined> = {};
  const KEYS = ["WXAI_HOME", "HOME", "USERPROFILE", "WXAI_AGENTRUNS_URL", "WXAI_AGENTRUNS_TOKEN"];

  beforeEach(() => {
    box = createUpgradeSandbox(PROJECT);
    for (const k of KEYS) saved[k] = process.env[k];
    for (const k of ["WXAI_HOME", "HOME", "USERPROFILE"]) process.env[k] = box.home;
    delete process.env.WXAI_AGENTRUNS_URL;
    delete process.env.WXAI_AGENTRUNS_TOKEN;
    mkdirSync(join(box.root, "decisions"), { recursive: true });
    writeFileSync(join(box.root, "decisions", "agentrun-log.jsonl"), JSON.stringify({ id: "a", projectid: PROJECT, model: "claude-haiku-5-5" }) + "\n");
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    box.cleanup();
  });

  const expectNoToken = (output: string): void => {
    expect(output.length).toBeGreaterThan(0);
    expect(output).not.toContain(TOKEN.slice(0, 12));
    // At most the last 4 characters: the last 5 are nowhere either.
    expect(output).not.toContain(TOKEN.slice(-5));
  };

  /** One stored token, refused by the server a moment later: the state in which every surface speaks. */
  const storeRefusedToken = (): void => {
    mkdirSync(join(box.home, ".wxai"), { recursive: true });
    writeFileSync(box.storeFile, JSON.stringify({ projects: { [PROJECT]: { token: TOKEN, root: box.root, url: "http://127.0.0.1:9/none", savedat: "2026-01-01T00:00:00.000Z" } } }));
    writeFileSync(join(box.root, "decisions", "agentrun-refused.jsonl"), JSON.stringify({ status: 401, time: "2026-01-02T00:00:00.000Z", waiting: 1 }) + "\n");
  };

  it("kit:configure shows at most the last 4 characters", () => {
    const r = handleKitConfigureCommand({ token: TOKEN, projectId: PROJECT, projectRoot: box.root, noSessionDefaults: true, noRescueTokens: true });
    expect(r.exitCode).toBe(0);
    expect(r.message).toContain("…TAIL");
    expectNoToken(r.message);
  });

  it("kit:configure names a refused argument the same way", () => {
    const r = handleKitConfigureCommand({ token: `${TOKEN.slice(0, -4)} TAIL`, projectId: PROJECT, projectRoot: box.root });
    expect(r.exitCode).toBe(2);
    expectNoToken(r.message);
  });

  it("kit:status", async () => {
    storeRefusedToken();
    mkdirSync(join(box.root, ".wxai"), { recursive: true });
    writeFileSync(join(box.root, ".wxai", "kit-runtime.json"), JSON.stringify({ schemaVersion: 1, services: {} }));
    for (const format of ["text", "json"] as const) {
      const r = await handleKitStatusCommand({ format, projectRoot: box.root });
      expect(r.output).toContain("refused (HTTP 401");
      expectNoToken(r.output);
    }
  });

  it("the session hook, at session start and session end", () => {
    storeRefusedToken();
    for (const event of ["SessionStart", "Stop"]) {
      const r = spawnSync(process.execPath, [join(box.root, "_wxAI", "routing", "forward-hook.mjs")], {
        input: JSON.stringify({ hook_event_name: event, cwd: box.root }),
        encoding: "utf-8",
        env: box.env({ CLAUDE_PROJECT_DIR: box.root }),
      });
      expect(r.stdout).toContain("refused (HTTP 401)");
      expectNoToken(r.stdout + r.stderr);
    }
  });

  it("the upgrade", () => {
    const r = box.upgrade({ WXKANBAN_API_TOKEN: TOKEN });
    expect(r.status).toBe(0);
    expect(r.output).toContain("Kit upgraded");
    expectNoToken(r.output);
  }, 60_000);
});
// [SCOPE 143 / T041] END
