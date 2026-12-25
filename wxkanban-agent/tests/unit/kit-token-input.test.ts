// SPEC-143 T043 (FR-030): the ways a token reaches kit:configure.

import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { PassThrough } from "stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KIT_TOKEN_HELP } from "../../core/orchestrator/command-handlers/kit-configure";
import { readTokenInput } from "../../core/orchestrator/command-handlers/kit-token-input";
import { runCli } from "../helpers/kit-cli";
import { createUpgradeSandbox, type UpgradeSandbox } from "../helpers/kit-upgrade-sandbox";

const TOKEN = "wxk_test_0123456789abcdefTAIL";
const PROJECT = "0192f0a8-1111-7000-8000-000000000001";
const HEAD = TOKEN.slice(0, 12);

// [SCOPE 143 / T043] BEGIN — standard input, hidden prompt, --token (FR-030)
function streams(isTTY: boolean): { input: PassThrough & { isTTY?: boolean }; output: PassThrough; shown: () => string } {
  const input: PassThrough & { isTTY?: boolean } = new PassThrough();
  input.isTTY = isTTY;
  const output = new PassThrough();
  let text = "";
  output.on("data", (c: Buffer) => (text += c.toString()));
  return { input, output, shown: () => text };
}

describe("readTokenInput", () => {
  it("--token-stdin reads standard input, without the line end", async () => {
    const s = streams(false);
    s.input.end(`${TOKEN}\n`);
    expect(await readTokenInput({ "token-stdin": "true" }, s)).toEqual({ token: TOKEN });
    expect(s.shown()).toBe("");
  });

  for (const flags of [{}, { "token-stdin": "true" }]) {
    it(`at a terminal with ${JSON.stringify(flags)}: asks, and echoes nothing of the answer`, async () => {
      const s = streams(true);
      const answer = readTokenInput(flags, s);
      for (const ch of TOKEN) s.input.write(ch);
      s.input.write("\r");
      expect(await answer).toEqual({ token: TOKEN });
      expect(s.shown()).toBe("Project API token (hidden as you type or paste): \n");
    });
  }

  it("Ctrl-C and Ctrl-D at the prompt give no token, whatever was typed", async () => {
    for (const keys of ["abc\x03", "\x04"]) {
      const s = streams(true);
      const answer = readTokenInput({}, s);
      s.input.write(keys);
      expect(await answer).toEqual({ token: "" });
    }
  });

  it("no flag and no terminal: no token, and standard input is not waited for", async () => {
    expect(await readTokenInput({}, streams(false))).toEqual({ token: "" });
  });

  it("--token still works; both forms, or a value after --token-stdin, are refused without showing it", async () => {
    expect(await readTokenInput({ token: TOKEN }, streams(false))).toEqual({ token: TOKEN });
    expect((await readTokenInput({ token: TOKEN, "token-stdin": "true" }, streams(false))).error).toContain("not both");
    const valued = await readTokenInput({ "token-stdin": TOKEN }, streams(false));
    expect(valued.error).toContain("takes no value");
    expect(valued.error).not.toContain(HEAD);
  });
});

describe("kit:configure from the command line", () => {
  let box: UpgradeSandbox;
  beforeEach(() => { box = createUpgradeSandbox(PROJECT); });
  afterEach(() => box.cleanup());
  const quiet = ["--no-session-defaults", "--no-rescue-tokens"];
  const kit = (): Record<string, unknown> => JSON.parse(readFileSync(join(box.root, ".wxai", "project.json"), "utf-8")).kit;

  it("--token-stdin configures the kit and stores the token; no process has it in its arguments", () => {
    const r = runCli(box, ["kit:configure", "--token-stdin", ...quiet], `${TOKEN}\n`);
    expect(r.output).toContain("project token stored on this machine");
    expect(r.status).toBe(0);
    expect(kit()).toMatchObject({ apiToken: TOKEN, projectId: PROJECT }); // the id comes from the project's own file
    expect(JSON.parse(readFileSync(box.storeFile, "utf-8")).projects[PROJECT].token).toBe(TOKEN);
    expect(box.processArgs()).toContain("token-store.mjs"); // the recorder saw the child that stores it
    expect(box.processArgs()).not.toContain(HEAD);
    expect(r.output).not.toContain(HEAD);
  }, 30_000);

  it("no flag, no input, no terminal: exits 2 with the line that names --token-stdin, and writes nothing", () => {
    for (const args of [["kit:configure"], ["kit:configure", "--token-stdin"], ["kit:configure", "--token-stdin", "--no-agent-runs"]]) {
      const r = runCli(box, args);
      expect(r.status).toBe(2);
      expect(r.output).toContain("kit:configure: no token given; put it on standard input: wxkanban-agent kit:configure --token-stdin");
    }
    expect(existsSync(join(box.root, ".wxai", "project.json"))).toBe(false);
    expect(existsSync(box.storeFile)).toBe(false);
  }, 60_000);

  it("--token still works", () => {
    const r = runCli(box, ["kit:configure", "--token", TOKEN, "--project-id", PROJECT, ...quiet]);
    expect(r.status).toBe(0);
    expect(kit().apiToken).toBe(TOKEN);
    expect(r.output).not.toContain(HEAD);
  }, 30_000);

  it("the send switch alone asks for no token", () => {
    const r = runCli(box, ["kit:configure", "--no-agent-runs"]);
    expect(r.status).toBe(0);
    expect(kit()).toEqual({ agentRuns: false });
  }, 30_000);

  it("names an older token that is still read first, without showing it", () => {
    writeFileSync(join(box.root, ".env"), "WXKANBAN_API_TOKEN=wxk_test_fedcba9876543210OLDT\n");
    const r = runCli(box, ["kit:configure", "--token-stdin", ...quiet], TOKEN);
    expect(r.status).toBe(0);
    expect(r.output).toContain("the project's .env file holds another token and is read before this one");
    expect(r.output).not.toContain("wxk_test_fed");
  }, 30_000);
});

describe("help", () => {
  it("shows the standard-input form first and says what --token leaves behind", () => {
    const text = KIT_TOKEN_HELP.join("\n");
    expect(text.indexOf("--token-stdin")).toBeLessThan(text.indexOf("--token <token>"));
    expect(text).toMatch(/--token <token>.*shell history.*process list/);
  });
});
// [SCOPE 143 / T043] END
