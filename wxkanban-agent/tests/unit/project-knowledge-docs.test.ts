/**
 * [SCOPE 163 / T008] Project knowledge for K.A.I.N. (SPEC-163 FR-007, Amendment A / DQ-10).
 * The fixed generator, the masking pass and the publish-when-changed path. DB-free: specs come
 * from a temp dir and the MCP server is a fake fetch.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildApplicationDoc,
  buildCapabilities,
  buildFeaturesDoc,
  knowledgeRoomLine,
  publishProjectKnowledge,
  readKnowledgeState,
  readSpecSummaries,
} from "../../apps/remote-bridge/src/project-knowledge-docs";

const SECRET = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";

// [SCOPE 163 / T008] BEGIN — test helper: a temp Project with two specs
function seedProject(): string {
  const root = mkdtempSync(join(tmpdir(), "wx-knowledge-"));
  const a = join(root, "specs", "001-task-board");
  const b = join(root, "specs", "002-billing");
  mkdirSync(a, { recursive: true });
  mkdirSync(b, { recursive: true });
  mkdirSync(join(root, "specs", "Project-Scope"), { recursive: true });
  writeFileSync(
    join(a, "spec.md"),
    `# Spec 001: Task Board\n\n**Status**: Draft\n\n## Overview\n\nA kanban board for tasks.\nOwner andy@example.com, key ${SECRET}.\n\n## Other\n\nnot overview\n`,
  );
  writeFileSync(join(a, "tasks.md"), "- [x] T001 one\n- [ ] T002 two\n- [X] T003 three\n");
  writeFileSync(join(b, "spec.md"), "# Feature Specification: Billing\n\n**Status**: `planned`\n");
  writeFileSync(join(root, "specs", "Project-Scope", "001-x.md"), "# not a spec folder\n");
  return root;
}
// [SCOPE 163 / T008] END

// [SCOPE 163 / T008] BEGIN — test helper: a fake MCP server that records tool calls
function fakeMcp(fail?: string): { fetchImpl: typeof fetch; calls: Array<{ name: string; args: Record<string, unknown>; auth: string }> } {
  const calls: Array<{ name: string; args: Record<string, unknown>; auth: string }> = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { params: { name: string; arguments: Record<string, unknown> } };
    const headers = init.headers as Record<string, string>;
    calls.push({ name: body.params.name, args: body.params.arguments, auth: headers.authorization });
    if (fail === body.params.name) return new Response("nope", { status: 500 });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "{}" }] } }), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}
// [SCOPE 163 / T008] END

const withToken = <T>(call: (t: string) => Promise<T>): Promise<T> => call("tok-1");

describe("readSpecSummaries", () => {
  it("reads spec folders only, with title, status, overview and task progress", () => {
    const specs = readSpecSummaries(seedProject());
    expect(specs.map((s) => s.number)).toEqual(["001", "002"]);
    expect(specs[0]).toMatchObject({ title: "Task Board", status: "draft", tasksDone: 2, tasksTotal: 3 });
    expect(specs[0].overview).toContain("A kanban board for tasks.");
    expect(specs[0].overview).not.toContain("not overview");
    expect(specs[1]).toMatchObject({ title: "Billing", status: "planned", overview: "", tasksTotal: 0 });
  });

  it("a Project with no specs folder gives none", () => {
    expect(readSpecSummaries(mkdtempSync(join(tmpdir(), "wx-knowledge-empty-")))).toEqual([]);
  });
});

describe("the generated bodies", () => {
  it("hold no secret and no e-mail address", () => {
    const specs = readSpecSummaries(seedProject());
    for (const body of [buildApplicationDoc("Demo", specs), buildFeaturesDoc("Demo", specs), JSON.stringify(buildCapabilities(specs))]) {
      expect(body).not.toContain(SECRET);
      expect(body).not.toContain("andy@example.com");
    }
  });

  it("Features has one section per spec; Application groups by status", () => {
    const specs = readSpecSummaries(seedProject());
    const features = buildFeaturesDoc("Demo", specs);
    expect(features).toContain("## SPEC-001 — Task Board");
    expect(features).toContain("## SPEC-002 — Billing");
    expect(features).toContain("- Progress: 2/3 tasks done");
    const app = buildApplicationDoc("Demo", specs);
    expect(app).toContain("## Status: draft");
    expect(app).toContain("## Status: planned");
    expect(app).toContain("- Tasks: 2/3 done");
  });

  it("the same specs give the same bodies, byte for byte", () => {
    const a = readSpecSummaries(seedProject());
    const b = readSpecSummaries(seedProject());
    expect(buildApplicationDoc("Demo", a)).toBe(buildApplicationDoc("Demo", b));
    expect(buildFeaturesDoc("Demo", a)).toBe(buildFeaturesDoc("Demo", b));
    expect(JSON.stringify(buildCapabilities(a))).toBe(JSON.stringify(buildCapabilities(b)));
  });

  it("one capability per spec with a plain description", () => {
    const caps = buildCapabilities(readSpecSummaries(seedProject()));
    expect(caps).toHaveLength(2);
    expect(caps[0]).toMatchObject({ owner: "SPEC-001", capabilityType: "process", name: "SPEC-001 Task Board" });
    expect(caps[1].description).toContain("Status: planned");
  });
});

describe("publishProjectKnowledge", () => {
  it("not connected writes nothing", async () => {
    const root = seedProject();
    const r = await publishProjectKnowledge({ root, projectName: "Demo", projectId: "p-1", mcpUrl: "https://mcp.test" });
    expect(r).toMatchObject({ connected: false, published: [] });
    expect(readKnowledgeState(root)).toEqual({});
    expect(knowledgeRoomLine(r)).toBeNull();
  });

  it("saves both documents and the index, then nothing while unchanged, then only what changed", async () => {
    const root = seedProject();
    const mcp = fakeMcp();
    const opts = { root, projectName: "Demo", projectId: "p-1", mcpUrl: "https://mcp.test/", withToken, fetchImpl: mcp.fetchImpl };

    const first = await publishProjectKnowledge(opts);
    expect(first.published).toEqual(["Application", "Features", "capabilities"]);
    expect(mcp.calls.map((c) => c.name)).toEqual(["project.upsert_document", "project.upsert_document", "project.index_capabilities"]);
    expect(mcp.calls[0].args).toMatchObject({ projectId: "p-1", title: "Application", doctype: "Application" });
    expect(mcp.calls[1].args).toMatchObject({ projectId: "p-1", title: "Features", doctype: "Features" });
    expect(mcp.calls[2].args).toMatchObject({ sourceRef: "app:p-1", sourceType: "app" });
    expect(mcp.calls.every((c) => c.auth === "Bearer tok-1")).toBe(true);
    expect(knowledgeRoomLine(first)).toContain("Project knowledge updated for K.A.I.N.");

    mcp.calls.length = 0;
    const second = await publishProjectKnowledge(opts);
    expect(second.published).toEqual([]);
    expect(mcp.calls).toHaveLength(0);
    expect(knowledgeRoomLine(second)).toBeNull();

    // A check-in changed one spec's tasks: progress moves in Application, Features and the index.
    writeFileSync(join(root, "specs", "002-billing", "tasks.md"), "- [x] T001 done\n");
    const third = await publishProjectKnowledge(opts);
    expect(third.published).toEqual(["Application", "Features", "capabilities"]);

    // Only the overview text changed: Features and the index move, Application does not.
    mcp.calls.length = 0;
    writeFileSync(join(root, "specs", "002-billing", "spec.md"), "# Feature Specification: Billing\n\n**Status**: planned\n\n## Overview\n\nInvoices.\n");
    const fourth = await publishProjectKnowledge(opts);
    expect(fourth.published).toEqual(["Features", "capabilities"]);
    expect(fourth.unchanged).toEqual(["Application"]);
  });

  it("a failed save is not recorded, so the next run retries it", async () => {
    const root = seedProject();
    const failing = fakeMcp("project.upsert_document");
    await expect(
      publishProjectKnowledge({ root, projectName: "Demo", projectId: "p-1", mcpUrl: "https://mcp.test", withToken, fetchImpl: failing.fetchImpl }),
    ).rejects.toThrow("project.upsert_document failed (500)");
    expect(readKnowledgeState(root)).toEqual({});
    const ok = fakeMcp();
    const r = await publishProjectKnowledge({ root, projectName: "Demo", projectId: "p-1", mcpUrl: "https://mcp.test", withToken, fetchImpl: ok.fetchImpl });
    expect(r.published).toEqual(["Application", "Features", "capabilities"]);
  });

  it("a Project with no specs saves nothing", async () => {
    const mcp = fakeMcp();
    const root = mkdtempSync(join(tmpdir(), "wx-knowledge-none-"));
    const r = await publishProjectKnowledge({ root, projectName: "Demo", projectId: "p-1", mcpUrl: "https://mcp.test", withToken, fetchImpl: mcp.fetchImpl });
    expect(r.published).toEqual([]);
    expect(mcp.calls).toHaveLength(0);
  });
});
