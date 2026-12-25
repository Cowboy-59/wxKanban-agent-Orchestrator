// SPEC-143 T042 (FR-029, FR-031): the kit:store-token command and kit:configure's send switch.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentRunsOption, handleKitConfigureCommand, otherTokenReadFirst } from "../../core/orchestrator/command-handlers/kit-configure";
import { handleKitStoreTokenCommand } from "../../core/orchestrator/command-handlers/kit-store-token";
import { runCli } from "../helpers/kit-cli";
import { createUpgradeSandbox, type UpgradeSandbox } from "../helpers/kit-upgrade-sandbox";

const TOKEN = "wxk_test_0123456789abcdefTAIL";
const OLD_TOKEN = "wxk_test_fedcba9876543210OLDT";
const PROJECT = "0192f0a8-1111-7000-8000-000000000001";
// vitest runs the test file in a VM that `new Function` import cannot serve; the CLI test below uses the real one.
const importEsm = (spec: string): Promise<unknown> => import(spec);

let box: UpgradeSandbox;
const savedHome = process.env.WXAI_HOME;
beforeEach(() => {
  box = createUpgradeSandbox(PROJECT);
  process.env.WXAI_HOME = box.home;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.WXAI_HOME;
  else process.env.WXAI_HOME = savedHome;
  box.cleanup();
});

const settingsFile = (): string => join(box.root, ".wxai", "project.json");
const readSettings = (): { kit: Record<string, unknown> } & Record<string, unknown> => JSON.parse(readFileSync(settingsFile(), "utf-8"));
const putSettings = (body: unknown): void => {
  mkdirSync(join(box.root, ".wxai"), { recursive: true });
  writeFileSync(settingsFile(), typeof body === "string" ? body : JSON.stringify(body));
};
const configure = (extra: Partial<Parameters<typeof handleKitConfigureCommand>[0]>) =>
  handleKitConfigureCommand({ token: "", projectId: PROJECT, projectRoot: box.root, noSessionDefaults: true, noRescueTokens: true, ...extra });

// [SCOPE 143 / T042] BEGIN — kit:store-token (FR-031)
describe("kit:store-token", () => {
  it("stores the configured token, prints one line without it, and writes no config or hook", async () => {
    putSettings({ kit: { apiToken: TOKEN } });
    const before = readFileSync(settingsFile(), "utf-8");
    const r = await handleKitStoreTokenCommand({ projectRoot: box.root, env: {}, importEsm });
    expect(r).toEqual({ exitCode: 0, message: "agent runs: project token stored on this machine (read from .wxai/project.json)" });
    expect(JSON.parse(readFileSync(box.storeFile, "utf-8")).projects[PROJECT].token).toBe(TOKEN);
    expect(readFileSync(settingsFile(), "utf-8")).toBe(before);
    expect(existsSync(join(box.root, ".claude"))).toBe(false);
  });

  it("with no configured token exits 1 and names kit:configure --token-stdin", async () => {
    const r = await handleKitStoreTokenCommand({ projectRoot: box.root, env: {}, importEsm });
    expect(r.exitCode).toBe(1);
    expect(r.message).toContain("kit:configure --token-stdin");
    expect(existsSync(box.storeFile)).toBe(false);
  });

  it("switched off: exits 0, stores nothing and says so", async () => {
    putSettings({ kit: { apiToken: TOKEN, agentRuns: false } });
    const r = await handleKitStoreTokenCommand({ projectRoot: box.root, env: {}, importEsm });
    expect(r).toEqual({ exitCode: 0, message: "agent runs: not sent for this project" });
    expect(existsSync(box.storeFile)).toBe(false);
  });

  it("says so when the project's kit has no reader", async () => {
    rmSync(join(box.root, "_wxAI"), { recursive: true });
    const r = await handleKitStoreTokenCommand({ projectRoot: box.root, env: {}, importEsm });
    expect(r.exitCode).toBe(1);
    expect(r.message).toContain("configured-token.mjs not found");
  });

  it("runs from the command line, also in a folder with no kit project file, and shows no token", () => {
    putSettings({ kit: { apiToken: TOKEN, projectId: PROJECT } });
    rmSync(join(box.root, ".wxkanban-project.json"));
    const r = runCli(box, ["kit:store-token"]);
    expect(r.output).toContain("agent runs: project token stored on this machine (read from .wxai/project.json)");
    expect(r.status).toBe(0);
    expect(r.output).not.toContain(TOKEN.slice(0, 12));
  }, 30_000);

  it("the help lists the command and the switch", () => {
    // Not the bare `--help`: that one also runs the startup checks (cockpit install, kit version).
    const { status, output } = runCli(box, ["kit:store-token", "--help"]);
    expect(status).toBe(0);
    expect(existsSync(box.storeFile)).toBe(false);
    for (const text of ["kit:store-token", "kit:configure --no-agent-runs", "kit:configure --agent-runs"]) expect(output).toContain(text);
  }, 30_000);
});
// [SCOPE 143 / T042] END

// [SCOPE 143 / T042] BEGIN — the send switch of kit:configure (FR-029, D-0302)
describe("kit:configure --agent-runs / --no-agent-runs", () => {
  it("records one boolean, needs no token, and keeps every other setting", () => {
    putSettings({ lifecycleStage: "Design", kit: { apiToken: TOKEN, mcpBaseUrl: "https://mcp.example" } });
    const off = configure({ agentRuns: false });
    expect(off.exitCode).toBe(0);
    expect(off.message).toContain("agent runs: not sent for this project");
    expect(readSettings()).toEqual({ lifecycleStage: "Design", kit: { apiToken: TOKEN, mcpBaseUrl: "https://mcp.example", agentRuns: false } });
    const on = configure({ agentRuns: true });
    expect(on.message).toContain("kit:store-token");
    expect(readSettings().kit.agentRuns).toBe(true);
    expect(existsSync(box.storeFile)).toBe(false);
  });

  it("with a token and the switch off: configured and hooked, but no token stored on the machine", () => {
    const r = configure({ token: TOKEN, agentRuns: false });
    expect(r.exitCode).toBe(0);
    expect(r.message).toContain("agent runs: not sent for this project");
    expect(r.message).toContain("routing hooks:");
    expect(readSettings().kit).toMatchObject({ apiToken: TOKEN, agentRuns: false });
    expect(existsSync(box.storeFile)).toBe(false);
  });

  it("a later kit:configure without the switch keeps it off", () => {
    configure({ agentRuns: false });
    expect(configure({ token: TOKEN }).message).toContain("agent runs: not sent for this project");
    expect(readSettings().kit.agentRuns).toBe(false);
    expect(existsSync(box.storeFile)).toBe(false);
  });

  it("refuses to replace a settings file that is not valid JSON", () => {
    putSettings("{ not json");
    const r = configure({ agentRuns: false });
    expect(r.exitCode).toBe(1);
    expect(r.message).toContain("not valid JSON");
    expect(readFileSync(settingsFile(), "utf-8")).toBe("{ not json");
  });

  it("with a token, a settings file with a BOM keeps its other keys and its switch", () => {
    putSettings("\uFEFF" + JSON.stringify({ lifecycleStage: "Design", kit: { agentRuns: false } }));
    const r = configure({ token: TOKEN });
    expect(r.exitCode).toBe(0);
    expect(r.message).toContain("agent runs: not sent for this project");
    expect(readSettings()).toMatchObject({ lifecycleStage: "Design", kit: { apiToken: TOKEN, agentRuns: false } });
    expect(existsSync(box.storeFile)).toBe(false);
  });

  it("with --write-to=.env, a switch in a settings file with a BOM still counts as off", () => {
    putSettings("\uFEFF" + JSON.stringify({ kit: { agentRuns: false } }));
    const r = configure({ token: TOKEN, writeTo: ".env" });
    expect(r.exitCode).toBe(0);
    expect(r.message).toContain("agent runs: not sent for this project");
    expect(existsSync(box.storeFile)).toBe(false);
  });

  it.each([".wxai", ".env"] as const)("with a token and an unreadable settings file (--write-to=%s): refuses and writes nothing", (writeTo) => {
    const broken = '{ "lifecycleStage": "Design", "kit": { "agentRuns": false }, }';
    putSettings(broken);
    const store = JSON.stringify({ projects: { other: { token: OLD_TOKEN } } });
    mkdirSync(join(box.home, ".wxai"), { recursive: true });
    writeFileSync(box.storeFile, store);
    const r = configure({ token: TOKEN, writeTo });
    expect(r).toEqual({
      exitCode: 1,
      writtenTo: null,
      message: `kit:configure: ${settingsFile()} is not valid JSON; repair it, then run kit:configure again`,
    });
    expect(readFileSync(settingsFile(), "utf-8")).toBe(broken);
    expect(readFileSync(box.storeFile, "utf-8")).toBe(store);
    expect(existsSync(join(box.root, ".env"))).toBe(false);
    expect(existsSync(join(box.root, ".claude"))).toBe(false);
  });

  it("reads the two flags, and refuses both at once or a value", () => {
    expect(agentRunsOption({})).toEqual({});
    expect(agentRunsOption({ "agent-runs": "true" })).toEqual({ value: true });
    expect(agentRunsOption({ "no-agent-runs": true })).toEqual({ value: false });
    expect(agentRunsOption({ "agent-runs": "true", "no-agent-runs": "true" }).error).toContain("not both");
    expect(agentRunsOption({ "no-agent-runs": "maybe" }).error).toBeTruthy();
  });
});
// [SCOPE 143 / T042] END

// [SCOPE 143 / T042] BEGIN — kit:configure reads back through the one reader (FR-029, D-0301)
describe("another token read before the one just written", () => {
  it("is named by its place, never shown", async () => {
    configure({ token: TOKEN });
    expect(await otherTokenReadFirst({ projectRoot: box.root, token: TOKEN, env: {}, importEsm })).toBeNull();
    const note = await otherTokenReadFirst({ projectRoot: box.root, token: TOKEN, env: { WXKANBAN_API_TOKEN: OLD_TOKEN }, importEsm });
    expect(note).toContain("the WXKANBAN_API_TOKEN environment value holds another token");
    expect(note).not.toContain(OLD_TOKEN.slice(0, 12));
  });
});
// [SCOPE 143 / T042] END
