/**
 * SPEC-165 — the Session Inbox, the Session Outbox and the Developer Session state, as the
 * Project Agent sees them. The room's `session <text>` lands here as one instruction file; the
 * Developer Session's hooks (`_wxAI/remote/session-*.mjs`, plain Node, no dependencies) take it,
 * mark the session state, and hand the reply back through the outbox. This side writes the
 * inbox, reads the state and the outbox, and expires what nobody took.
 *
 * Every file read here is parsed through a schema; a malformed file is deleted unrun and logged.
 * Text is masked before it is written and again before it is posted. No network, no database.
 */
import { randomUUID } from "crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { z } from "zod";
import { redactSecrets } from "./redact";
import { ensureHandoffGitignore } from "../../../core/handoff-gitignore";

// [SCOPE 165 / T006] BEGIN — The Developer Session state file: idle | working and the turn's origin (FR-003)
/** Written by the hooks: UserPromptSubmit and a delivered instruction write working, Stop writes idle. */
export const SESSION_STATE_REL = join(".wxai", "session-state.json");

/** "local" for a prompt typed in the session; otherwise the id of the Session Instruction the turn runs. */
export const LOCAL_ORIGIN = "local";

export const sessionStateSchema = z.object({
  state: z.enum(["idle", "working"]),
  origin: z.string().min(1).max(100),
  sessionId: z.string().max(200).optional(),
  at: z.string().max(40),
  pushRefused: z.boolean().optional(),
});

export type SessionState = z.infer<typeof sessionStateSchema>;

/** The state file, or null when it is missing or does not parse. Never throws. */
export function readSessionState(repoRoot: string): SessionState | null {
  try {
    const parsed = sessionStateSchema.safeParse(JSON.parse(readFileSync(join(repoRoot, SESSION_STATE_REL), "utf-8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** What the heartbeat sends as `sessionState`: the file's state, or nothing when there is no file. */
export function heartbeatSessionState(repoRoot: string): "idle" | "working" | undefined {
  return readSessionState(repoRoot)?.state;
}
// [SCOPE 165 / T006] END

// [SCOPE 165 / T009] BEGIN — The Session Inbox: one masked, schema-checked instruction file per `session <text>` (FR-004)
export const SESSION_INBOX_REL = join(".wxai", "session-inbox");
/** The Inbox Claim: the id of the one session that takes instructions (FR-005). */
export const SESSION_CLAIM_REL = join(SESSION_INBOX_REL, "claim");
/** The idle watcher's own record: its pid and the session it watches for (FR-007). */
export const SESSION_WATCHER_REL = join(SESSION_INBOX_REL, "watcher.json");
export const INSTRUCTION_MAX = 4000;
export const SENDER_NAME_MAX = 200;

/** `<created ms, 13 digits>-<uuid>.json`: the name sorts oldest first. */
const INSTRUCTION_NAME = /^(\d{13})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/;

export const instructionSchema = z
  .object({
    version: z.literal(1),
    id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
    text: z.string().min(1).max(INSTRUCTION_MAX),
    senderUserId: z.string().min(1).max(100),
    senderName: z.string().min(1).max(SENDER_NAME_MAX),
    created: z.string().datetime({ offset: true }),
  })
  .strict();

export type SessionInstruction = z.infer<typeof instructionSchema>;

export interface InstructionInput {
  text: string;
  /** The room message's author id, never anything read from the text. */
  senderUserId: string;
  /** The room message's display name. */
  senderName: string;
}

export function sessionInboxDir(repoRoot: string): string {
  return join(repoRoot, SESSION_INBOX_REL);
}

function cap(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Mask first, then cap, so a cap can never cut a secret in half and leave its tail unmasked. */
export function maskAndCap(text: string, max: number): string {
  return cap(redactSecrets(text).text, max);
}

/** The instruction's file name: created time first, so a plain sort is oldest first. */
export function instructionFileName(created: Date, id: string): string {
  return `${String(created.getTime()).padStart(13, "0")}-${id}.json`;
}

/**
 * Writes one instruction file atomically (temp file, then rename) and returns what was written.
 * The text and the sender's name are masked; the text is capped at 4,000 characters.
 */
export function writeInstruction(repoRoot: string, input: InstructionInput, now: Date = new Date()): SessionInstruction {
  ensureHandoffGitignore(repoRoot); // never creates a .gitignore, never throws
  const instruction: SessionInstruction = instructionSchema.parse({
    version: 1,
    id: randomUUID(),
    text: maskAndCap(input.text.trim(), INSTRUCTION_MAX),
    senderUserId: input.senderUserId,
    senderName: maskAndCap(input.senderName.trim() || "someone", SENDER_NAME_MAX),
    created: now.toISOString(),
  });
  const dir = sessionInboxDir(repoRoot);
  mkdirSync(dir, { recursive: true });
  const name = instructionFileName(now, instruction.id);
  const tmp = join(dir, `.${name}.${process.pid}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(instruction, null, 2)}\n`, { encoding: "utf-8", flag: "wx", mode: 0o600 });
    renameSync(tmp, join(dir, name));
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* best effort */
    }
    throw err;
  }
  return instruction;
}

export interface InboxFile {
  path: string;
  name: string;
  /** From the file name, so a file that does not parse still has an age. */
  createdMs: number;
}

/** The waiting instruction files, oldest first. Temp files, the claim and the watcher record are not listed. */
export function listInstructions(repoRoot: string): InboxFile[] {
  const dir = sessionInboxDir(repoRoot);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .map((name) => ({ name, m: INSTRUCTION_NAME.exec(name) }))
    .filter((x): x is { name: string; m: RegExpExecArray } => x.m !== null)
    .map(({ name, m }) => ({ path: join(dir, name), name, createdMs: Number(m[1]) }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** One instruction file through the schema; null when it is unreadable or malformed. */
export function readInstruction(path: string): SessionInstruction | null {
  try {
    const parsed = instructionSchema.safeParse(JSON.parse(readFileSync(path, "utf-8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
// [SCOPE 165 / T009] END

// [SCOPE 165 / T014] BEGIN — Hold and expire: is a session open to take it, and the 4-hour sweep (FR-009)
export const HOLD_MS = 4 * 60 * 60 * 1000;

export const NO_SESSION_LINE = "No session open — held until one opens (4h)";

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The session id in the Inbox Claim, or null. */
export function readClaim(repoRoot: string): string | null {
  try {
    const id = readFileSync(join(repoRoot, SESSION_CLAIM_REL), "utf-8").trim();
    return id ? id : null;
  } catch {
    return null;
  }
}

/** True when the claimed session's watcher runs (FR-007). */
export function watcherAlive(repoRoot: string, sessionId: string, pidAlive: (pid: number) => boolean = defaultPidAlive): boolean {
  try {
    const w = JSON.parse(readFileSync(join(repoRoot, SESSION_WATCHER_REL), "utf-8")) as { pid?: unknown; sessionId?: unknown };
    return typeof w.pid === "number" && w.sessionId === sessionId && pidAlive(w.pid);
  } catch {
    return false;
  }
}

/**
 * A Developer Session is open to take an instruction now: the claimed session is mid-turn (it takes
 * it at turn end, FR-006) or its idle watcher runs (FR-007). Otherwise the instruction is held.
 */
export function sessionOpen(repoRoot: string, pidAlive: (pid: number) => boolean = defaultPidAlive): boolean {
  const claim = readClaim(repoRoot);
  if (!claim) return false;
  if (watcherAlive(repoRoot, claim, pidAlive)) return true;
  const state = readSessionState(repoRoot);
  return state?.sessionId === claim && state.state === "working";
}

export interface SweepHandlers {
  /** An instruction older than 4 hours, already deleted. */
  onExpired: (instruction: SessionInstruction) => void;
  /** A file that did not parse, already deleted unrun. */
  onMalformed: (name: string) => void;
}

/**
 * Deletes every instruction older than 4 hours and every malformed one. Each expired instruction
 * is reported once, after its file is gone, so a second sweep can never report it again.
 */
export function sweepInbox(repoRoot: string, now: Date, handlers: SweepHandlers): void {
  for (const f of listInstructions(repoRoot)) {
    const instruction = readInstruction(f.path);
    const expired = now.getTime() - f.createdMs > HOLD_MS;
    if (instruction && !expired) continue;
    try {
      unlinkSync(f.path);
    } catch {
      continue; // taken by a session at this moment, or already gone: nothing to report
    }
    if (!instruction) handlers.onMalformed(f.name);
    else handlers.onExpired(instruction);
  }
}

/** The one room line for an expired instruction: no more of the text than the reply tag shows. */
export function expiryLine(instruction: SessionInstruction): string {
  return `Expired — no session took ${instruction.senderName}'s instruction within 4h, so it was deleted: "${headOf(instruction.text)}"`;
}
// [SCOPE 165 / T014] END

// [SCOPE 165 / T013] BEGIN — The Session Outbox: delivery receipts and replies from the hooks (FR-008, FR-011)
export const SESSION_OUTBOX_REL = join(".wxai", "session-outbox");
export const REPLY_MAX = 2000;
export const HEAD_MAX = 60;
/** What the hook may hand over; the agent caps the posted reply at 2,000. */
const OUTBOX_TEXT_MAX = 20_000;

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

export const outboxSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("delivered"),
      instructionId: uuid,
      senderUserId: z.string().min(1).max(100),
      senderName: z.string().min(1).max(SENDER_NAME_MAX),
      sessionId: z.string().max(200),
      at: z.string().max(40),
    })
    .strict(),
  z
    .object({
      kind: z.literal("reply"),
      instructionId: uuid,
      senderUserId: z.string().min(1).max(100),
      senderName: z.string().min(1).max(SENDER_NAME_MAX),
      head: z.string().max(HEAD_MAX * 4),
      text: z.string().max(OUTBOX_TEXT_MAX),
      pushRefused: z.boolean().optional(),
      at: z.string().max(40),
    })
    .strict(),
]);

export type OutboxRecord = z.infer<typeof outboxSchema>;

/** The first 60 characters of an instruction, on one line. */
export function headOf(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > HEAD_MAX ? `${flat.slice(0, HEAD_MAX)}…` : flat;
}

export const PUSH_NEEDS_LINE = "Push needs `push` and CONFIRMED in the room; a session instruction never pushes.";

/** The room post for one reply: tagged, masked, the reply capped at 2,000 characters (FR-008). */
export function formatReply(rec: Extract<OutboxRecord, { kind: "reply" }>): string {
  const tag = `↳ re: ${maskAndCap(rec.senderName, SENDER_NAME_MAX)} — ${maskAndCap(headOf(rec.head), HEAD_MAX + 1)}`;
  const body = maskAndCap(rec.text.trim() || "(the session ended its turn with no message)", REPLY_MAX);
  return rec.pushRefused ? `${tag}\n${body}\n${PUSH_NEEDS_LINE}` : `${tag}\n${body}`;
}

export interface DrainHandlers {
  onRecord: (rec: OutboxRecord) => void;
  onMalformed: (name: string) => void;
}

/** Reads every outbox file oldest first, deletes it, then hands it on: each runs at most once. */
export function drainOutbox(repoRoot: string, handlers: DrainHandlers): void {
  const dir = join(repoRoot, SESSION_OUTBOX_REL);
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json") && !n.startsWith(".")).sort();
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(dir, name);
    let raw: string;
    try {
      raw = readFileSync(path, "utf-8");
      unlinkSync(path);
    } catch {
      continue;
    }
    let parsed: ReturnType<typeof outboxSchema.safeParse>;
    try {
      parsed = outboxSchema.safeParse(JSON.parse(raw));
    } catch {
      handlers.onMalformed(name);
      continue;
    }
    if (parsed.success) handlers.onRecord(parsed.data);
    else handlers.onMalformed(name);
  }
}

/** True when the outbox folder exists; the poll skips the read otherwise. */
export function outboxExists(repoRoot: string): boolean {
  return existsSync(join(repoRoot, SESSION_OUTBOX_REL));
}
// [SCOPE 165 / T013] END
