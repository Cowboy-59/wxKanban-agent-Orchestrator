/**
 * [SCOPE 165 / T021] DQ-15: every Claude session the Project Agent starts runs the project's hooks,
 * so each must start as the agent's own (WXAI_REMOTE=1): it never claims the Session Inbox or takes a
 * room instruction (SPEC-165 FR-005), runs unattended, and never inherits the Anthropic API key
 * (SCOPE-102 FR-013). Covers the two sessions T021 found without it: the rolling session summary and
 * the pre-push review.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryFn } from "../../apps/remote-bridge/src/sdk-loader";

type SeenArgs = { options?: { env?: Record<string, string | undefined> } };
const seen: SeenArgs[] = [];
const replyText = { value: "" };

const recordingQuery = (args: SeenArgs) => {
  seen.push(args);
  const text = replyText.value;
  async function* iterable() {
    yield { type: "result", result: text } as never;
  }
  return Object.assign(iterable(), { close: () => undefined });
};

vi.mock("../../apps/remote-bridge/src/sdk-loader", () => ({
  loadAgentSdk: async () => ({ query: recordingQuery }),
}));

import { runReview } from "../../apps/remote-bridge/src/push-gate";
import { SessionSummaryTracker } from "../../apps/remote-bridge/src/session-summary";

const expectAgentEnv = (env: Record<string, string | undefined> | undefined) => {
  expect(env?.["WXAI_REMOTE"]).toBe("1");
  expect(env?.["WXAI_UNATTENDED"]).toBe("1");
  expect(env && "ANTHROPIC_API_KEY" in env).toBe(false);
};

describe("DQ-15 the Project Agent's side sessions start as the agent's own", () => {
  const saved = { key: process.env["ANTHROPIC_API_KEY"], use: process.env["WXKANBAN_REMOTE_USE_API_KEY"] };
  let repoRoot = "";

  beforeEach(() => {
    seen.length = 0;
    process.env["ANTHROPIC_API_KEY"] = "test-key-not-real";
    delete process.env["WXKANBAN_REMOTE_USE_API_KEY"];
    repoRoot = mkdtempSync(join(tmpdir(), "agent-child-env-"));
  });

  afterEach(() => {
    if (saved.key === undefined) delete process.env["ANTHROPIC_API_KEY"];
    else process.env["ANTHROPIC_API_KEY"] = saved.key;
    if (saved.use !== undefined) process.env["WXKANBAN_REMOTE_USE_API_KEY"] = saved.use;
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it("the pre-push review starts with WXAI_REMOTE=1, unattended, and no Anthropic API key", async () => {
    replyText.value = "Reviewed nothing.\nVERDICT: CLEAN";
    const verdict = await runReview(repoRoot);
    expect(verdict.clean).toBe(true);
    expect(seen).toHaveLength(1);
    expectAgentEnv(seen[0]?.options?.env);
  });

  it("the rolling session summary starts with WXAI_REMOTE=1, unattended, and no Anthropic API key", async () => {
    mkdirSync(join(repoRoot, ".wxai"), { recursive: true });
    writeFileSync(join(repoRoot, ".wxai", "session-feed.jsonl"), `${JSON.stringify({ ts: "2026-12-18T00:00:00.000Z", text: "turn one" })}\n`);
    replyText.value = JSON.stringify({ summary: "s", lastEntry: "turn one", blockers: [] });
    // Once through the SDK loader (production path) and once through an injected query.
    await new SessionSummaryTracker({ repoRoot }).refresh();
    await new SessionSummaryTracker({ repoRoot, query: recordingQuery as unknown as QueryFn }).refresh();
    expect(seen).toHaveLength(2);
    for (const args of seen) expectAgentEnv(args.options?.env);
  });
});
