// What K.A.I.N. learns from the Project Agent's room posts (SPEC-163 FR-008, Amendment B / DQ-14,
// DQ-16). Pure: no I/O, no timers.
//
// K.A.I.N. counts as connected for KAIN_CONNECTED_MS after the agent RECEIVES a STATUS or a
// Session Start from it; each renews it. No heartbeat flag, no server change.
//
// Pull: the agent keeps its own last room posts in a rolling summary, masked, and adds it to the
// STATUS reply that answers K.A.I.N. Push: a question with choices that begins waiting is posted
// once, at once, for K.A.I.N., only while it is connected. Both only tell: neither answers or
// approves anything. Tool output (the "· " dot lines, Bash included) never enters either.

import { redactSecrets } from "./redact";

// [SCOPE 163 / T009] BEGIN — K.A.I.N. presence, the rolling room summary, the question push (FR-008, Amendment B)
/** DQ-16: connected for this long after the last STATUS or Session Start from K.A.I.N. */
export const KAIN_CONNECTED_MS = 60 * 60_000;

/** DQ-16: the summary keeps this many room posts. */
export const SUMMARY_MAX_POSTS = 20;

/** DQ-16: the rendered summary is capped at this many characters, oldest posts cut first. */
export const SUMMARY_MAX_CHARS = 4000;

/** The push shows at most this much of the question (the same cap as the SPEC-155 waitingQuestion). */
export const PUSH_QUESTION_MAX = 300;

/** The lead line of the summary block in a STATUS reply. */
export const SUMMARY_HEADING = "Recent room posts for K.A.I.N. (newest last):";

/** The lead line of the push. A plain line, not a tag (DQ-16). */
export const PUSH_LEAD = "For K.A.I.N.: a question with choices is waiting.";

/** The push's closing line: it tells, it never answers. */
export const PUSH_NOTE = "This post only tells. It answers and approves nothing.";

/** A tool line the bridge posts as "· <summary>": never in the summary or the push. */
export function isToolLine(text: string): boolean {
  return text.startsWith("· ");
}

/** When K.A.I.N. was last heard from by STATUS or Session Start. */
export class KainPresence {
  private lastSeen: number | undefined;

  constructor(private readonly windowMs: number = KAIN_CONNECTED_MS) {}

  /** A STATUS or a Session Start from K.A.I.N. arrived (not a replayed one). */
  seen(now: number): void {
    this.lastSeen = now;
  }

  isConnected(now: number): boolean {
    return this.lastSeen !== undefined && now - this.lastSeen < this.windowMs;
  }
}

/** The agent's last room posts, masked on the way in. */
export class RoomSummary {
  private readonly posts: string[] = [];

  constructor(
    private readonly maxPosts: number = SUMMARY_MAX_POSTS,
    private readonly maxChars: number = SUMMARY_MAX_CHARS,
  ) {}

  /** Keep one room post. Tool lines and empty posts are skipped. */
  add(text: string): void {
    if (isToolLine(text)) return;
    const masked = redactSecrets(text).text.trim();
    if (!masked) return;
    this.posts.push(masked);
    while (this.posts.length > this.maxPosts) this.posts.shift();
  }

  get size(): number {
    return this.posts.length;
  }

  /** The summary block, newest last, at most maxChars. Empty string when nothing was posted. */
  render(): string {
    if (this.posts.length === 0) return "";
    const lines = this.posts.map((p) => `- ${p.replace(/\s*\n\s*/g, " / ")}`);
    let body = [SUMMARY_HEADING, ...lines].join("\n");
    while (body.length > this.maxChars && lines.length > 1) {
      lines.shift();
      body = [SUMMARY_HEADING, ...lines].join("\n");
    }
    return body.length > this.maxChars ? body.slice(0, this.maxChars) : body;
  }
}

/**
 * One waiting question with its fixed answers. `ref` is the bridge object that holds it, compared
 * by identity, so a new question is told from one already pushed even when the words repeat.
 */
export interface ChoiceQuestion {
  ref: object;
  text: string;
  choices: string[];
}

/** The push post for K.A.I.N.: the masked, capped question and its choices. */
export function formatQuestionPush(q: ChoiceQuestion): string {
  const masked = redactSecrets(q.text).text;
  const text = masked.length > PUSH_QUESTION_MAX ? masked.slice(0, PUSH_QUESTION_MAX) : masked;
  return [PUSH_LEAD, "", `  ${text}`, "", `Choices: ${q.choices.join(" / ")}`, PUSH_NOTE].join("\n");
}

/**
 * Whether to push this question now: one is waiting, it was not pushed already, K.A.I.N. is
 * connected and sharing is on. Not connected means nothing is posted and nothing is queued.
 */
export function shouldPushQuestion(
  q: ChoiceQuestion | null,
  lastPushedRef: object | undefined,
  connected: boolean,
  sharing: boolean,
): q is ChoiceQuestion {
  return !!q && q.ref !== lastPushedRef && connected && sharing;
}
// [SCOPE 163 / T009] END
