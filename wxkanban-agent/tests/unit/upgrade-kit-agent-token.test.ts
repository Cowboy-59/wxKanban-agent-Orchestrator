// SPEC-143 T044 (FR-029): the real upgrade script stores the configured project token, in a throwaway project.
// Also T042: check-kit-version.mjs finds its token through the same reader.

import { spawn } from "child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { createServer } from "http";
import type { AddressInfo } from "net";
import { join, resolve } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createUpgradeSandbox, type UpgradeSandbox } from "../helpers/kit-upgrade-sandbox";

const TOKEN = "wxk_test_0123456789abcdefTAIL";
const OTHER = "wxk_test_fedcba9876543210OLDT";
const PROJECT = "0192f0a8-1111-7000-8000-000000000001";
const HEAD = TOKEN.slice(0, 12);
const TIMEOUT = 60_000;

let box: UpgradeSandbox;
beforeEach(() => { box = createUpgradeSandbox(PROJECT); });
afterEach(() => box.cleanup());

const settings = (kit: Record<string, unknown>): void => {
  mkdirSync(join(box.root, ".wxai"), { recursive: true });
  writeFileSync(join(box.root, ".wxai", "project.json"), JSON.stringify({ kit }));
};
const seedStore = (root: string): string => {
  mkdirSync(join(box.home, ".wxai"), { recursive: true });
  writeFileSync(box.storeFile, JSON.stringify({ projects: { [PROJECT]: { token: OTHER, root, savedat: "2026-01-01T00:00:00.000Z" } } }));
  return readFileSync(box.storeFile, "utf-8");
};

// [SCOPE 143 / T044] BEGIN — the upgrade fills an empty token store and nothing more (FR-029)
describe("upgrade-kit.mjs and the agent-run token (T044)", () => {
  it("an empty store and a configured token: stored for this project and folder, with the line", () => {
    settings({ apiToken: TOKEN });
    const r = box.upgrade();
    expect(r.status).toBe(0);
    expect(r.output).toContain("agent runs: project token stored on this machine");
    expect(JSON.parse(readFileSync(box.storeFile, "utf-8")).projects[PROJECT]).toMatchObject({ token: TOKEN, root: box.root });
    expect(box.processArgs()).toContain("--save"); // the recorder saw the child that stores it
    expect(box.processArgs()).not.toContain(HEAD);
    expect(r.output).not.toContain(HEAD);
  }, TIMEOUT);

  it("no configured token: stores nothing, says why, and the upgrade still succeeds", () => {
    const r = box.upgrade();
    expect(r.status).toBe(0);
    expect(r.output).toContain("agent runs: token NOT stored: no project token is configured; run kit:configure --token-stdin");
    expect(existsSync(box.storeFile)).toBe(false);
  }, TIMEOUT);

  it("a stored token is untouched, for this folder and for another one", () => {
    settings({ apiToken: TOKEN });
    for (const [root, line] of [
      [box.root, "already there, left as it is"],
      [join(box.home, "elsewhere"), "agent runs: token NOT stored: this project's token is stored for"],
    ]) {
      const before = seedStore(root);
      const r = box.upgrade();
      expect(r.status).toBe(0);
      expect(r.output).toContain(line);
      expect(readFileSync(box.storeFile, "utf-8")).toBe(before);
      expect(r.output).not.toContain(OTHER.slice(0, 12));
    }
  }, TIMEOUT);

  it("the switch off: stores nothing and says the project's runs are not sent", () => {
    settings({ apiToken: TOKEN, agentRuns: false });
    const r = box.upgrade();
    expect(r.status).toBe(0);
    expect(r.output).toContain("agent runs: not sent for this project");
    expect(existsSync(box.storeFile)).toBe(false);
  }, TIMEOUT);

  it("a kit without the reader: says the token was not stored, and the upgrade still succeeds", () => {
    settings({ apiToken: TOKEN });
    for (const kit of [box.root, join(box.root, "..", "source")]) rmSync(join(kit, "_wxAI", "routing", "configured-token.mjs"));
    const r = box.upgrade();
    expect(r.status).toBe(0);
    expect(r.output).toContain("agent runs: token NOT stored: _wxAI/routing/configured-token.mjs could not be loaded");
    expect(r.output).toContain("Kit upgraded");
  }, TIMEOUT);
});
// [SCOPE 143 / T044] END

// [SCOPE 143 / T042] BEGIN — the version check uses the one reader (FR-029)
describe("check-kit-version.mjs (T042)", () => {
  it("sends the token of the kit settings to the server, and prints none of it", async () => {
    settings({ apiToken: TOKEN });
    const script = join(box.root, "scripts", "check-kit-version.mjs");
    cpSync(resolve(__dirname, "..", "..", "..", "scripts", "check-kit-version.mjs"), script);
    const seen: (string | undefined)[] = [];
    const server = createServer((req, res) => {
      seen.push(req.headers.authorization);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ latestVersion: "9.9.8", upgradeAvailable: false }));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const child = spawn(process.execPath, [script, "--no-git-checks"], { cwd: box.root, env: box.env({ WXKANBAN_API_URL: url }) });
      let output = "";
      child.stdout.on("data", (d: Buffer) => (output += d.toString()));
      child.stderr.on("data", (d: Buffer) => (output += d.toString()));
      const status = await new Promise<number | null>((done) => child.on("close", done));
      expect(output).toContain("Kit is up to date (9.9.8)");
      expect(status).toBe(0);
      expect(seen).toEqual([`Bearer ${TOKEN}`]);
      expect(output).not.toContain(HEAD);
    } finally {
      server.close();
    }
  }, TIMEOUT);
});
// [SCOPE 143 / T042] END
