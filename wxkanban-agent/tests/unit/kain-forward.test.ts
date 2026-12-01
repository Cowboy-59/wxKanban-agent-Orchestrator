/**
 * [SCOPE 163 / T009] K.A.I.N. presence, the rolling room summary and the question push
 * (SPEC-163 FR-008, Amendment B / DQ-14, DQ-16). Pure: DB-free, network-free.
 */
import { describe, expect, it } from "vitest";
import {
  formatQuestionPush,
  isToolLine,
  KAIN_CONNECTED_MS,
  KainPresence,
  PUSH_LEAD,
  PUSH_NOTE,
  RoomSummary,
  shouldPushQuestion,
  SUMMARY_HEADING,
  SUMMARY_MAX_CHARS,
  SUMMARY_MAX_POSTS,
} from "../../apps/remote-bridge/src/kain-forward";

const SECRET = "ghp_" + "a".repeat(36);

describe("KainPresence", () => {
  it("is not connected until K.A.I.N. is heard from", () => {
    expect(new KainPresence().isConnected(1_000)).toBe(false);
  });

  it("is connected for 60 minutes after a STATUS or Session Start, and each renews it", () => {
    const p = new KainPresence();
    p.seen(0);
    expect(p.isConnected(KAIN_CONNECTED_MS - 1)).toBe(true);
    expect(p.isConnected(KAIN_CONNECTED_MS)).toBe(false);
    p.seen(KAIN_CONNECTED_MS);
    expect(p.isConnected(KAIN_CONNECTED_MS + 30 * 60_000)).toBe(true);
  });

  it("uses the DQ-16 constants", () => {
    expect(KAIN_CONNECTED_MS).toBe(60 * 60_000);
    expect(SUMMARY_MAX_POSTS).toBe(20);
    expect(SUMMARY_MAX_CHARS).toBe(4000);
  });
});

describe("RoomSummary", () => {
  it("skips tool lines (the Bash dot lines) and empty posts", () => {
    const s = new RoomSummary();
    s.add("· Bash: ls -la");
    s.add("   ");
    s.add("Built the login page.");
    expect(isToolLine("· Read x")).toBe(true);
    expect(s.size).toBe(1);
    expect(s.render()).toBe(`${SUMMARY_HEADING}\n- Built the login page.`);
  });

  it("masks each post on the way in", () => {
    const s = new RoomSummary();
    s.add(`token is ${SECRET}`);
    expect(s.render()).not.toContain(SECRET);
  });

  it("keeps only the last 20 posts, newest last", () => {
    const s = new RoomSummary();
    for (let i = 1; i <= 25; i++) s.add(`post ${i}`);
    expect(s.size).toBe(20);
    const out = s.render();
    expect(out).not.toContain("- post 5\n");
    expect(out).toContain("- post 6\n");
    expect(out.endsWith("- post 25")).toBe(true);
  });

  it("caps the rendered summary at 4,000 characters, cutting oldest first", () => {
    const s = new RoomSummary();
    for (let i = 0; i < 20; i++) s.add(`${i}:` + "x".repeat(500));
    const out = s.render();
    expect(out.length).toBeLessThanOrEqual(SUMMARY_MAX_CHARS);
    expect(out).toContain("19:");
    expect(out).not.toContain("- 0:");
  });

  it("folds a multi-line post onto one line", () => {
    const s = new RoomSummary();
    s.add("line one\n\nline two");
    expect(s.render()).toContain("- line one / line two");
  });

  it("is empty before anything is posted", () => {
    expect(new RoomSummary().render()).toBe("");
  });
});

describe("the question push", () => {
  const q = { ref: {}, text: `Push main to origin? ${SECRET}`, choices: ["CONFIRMED", "NO"] };

  it("names the question, masked, and its choices, and says it answers nothing", () => {
    const out = formatQuestionPush(q);
    expect(out.startsWith(PUSH_LEAD)).toBe(true);
    expect(out).toContain("Push main to origin?");
    expect(out).not.toContain(SECRET);
    expect(out).toContain("Choices: CONFIRMED / NO");
    expect(out).toContain(PUSH_NOTE);
  });

  it("caps the question at 300 characters", () => {
    const out = formatQuestionPush({ ref: {}, text: "y".repeat(900), choices: ["go"] });
    expect(out).toContain("y".repeat(300));
    expect(out).not.toContain("y".repeat(301));
  });

  it("pushes only a new question, only while connected and sharing", () => {
    expect(shouldPushQuestion(q, undefined, true, true)).toBe(true);
    expect(shouldPushQuestion(q, q.ref, true, true)).toBe(false);
    expect(shouldPushQuestion(q, undefined, false, true)).toBe(false);
    expect(shouldPushQuestion(q, undefined, true, false)).toBe(false);
    expect(shouldPushQuestion(null, undefined, true, true)).toBe(false);
  });
});
