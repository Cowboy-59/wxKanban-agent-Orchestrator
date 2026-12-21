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
import { dirname, join } from "path";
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
// [SCOPE 165 / T009] MODIFIED-BY — review fix: same-ms writes keep Inbox write order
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

/** The last file-name time this process wrote; see nameTimeFor. */
let lastNameMs = 0;

/**
 * The file-name time for a write at `now`. Two writes in the same millisecond would otherwise sort
 * by their random ids, so a write at or just behind the last one takes the next millisecond and the
 * Inbox stays in write order. A time more than a second behind (a caller's own clock) is kept as is.
 */
function nameTimeFor(now: Date): number {
  const t = now.getTime();
  const nameMs = t <= lastNameMs && lastNameMs - t < 1000 ? lastNameMs + 1 : t;
  lastNameMs = nameMs;
  return nameMs;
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
  const name = instructionFileName(new Date(nameTimeFor(now)), instruction.id);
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
// [SCOPE 165 / T039] MODIFIED-BY — an expired file is set aside, not deleted, until its expiry line is posted; settleExpired added (DQ-36)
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
  /** An instruction older than 4 hours, already out of the Inbox (set aside until its expiry line is posted, T039). */
  onExpired: (instruction: SessionInstruction) => void;
  /** A file that did not parse, already deleted unrun. */
  onMalformed: (name: string) => void;
}

/** An expired instruction waiting for its expiry line; the Inbox listing and the hooks skip a dot name. */
const EXPIRED_PREFIX = ".expired-";

/**
 * Takes every instruction older than 4 hours out of the Inbox and deletes every malformed one. An
 * expired file is renamed (atomic, so a session that takes it at this moment wins and nothing is
 * reported) to `.expired-<name>` and stays until its expiry line is posted (`settleExpired`, T039).
 * Each expired instruction is reported once, after it left the Inbox, so a second sweep can never
 * report it again.
 */
export function sweepInbox(repoRoot: string, now: Date, handlers: SweepHandlers): void {
  for (const f of listInstructions(repoRoot)) {
    const instruction = readInstruction(f.path);
    const expired = now.getTime() - f.createdMs > HOLD_MS;
    if (instruction && !expired) continue;
    try {
      if (instruction) renameSync(f.path, join(sessionInboxDir(repoRoot), `${EXPIRED_PREFIX}${f.name}`));
      else unlinkSync(f.path);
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

export interface SettleExpiredHandlers {
  /** Posts the expiry line; false (or a throw) keeps the file for the next sweep. */
  onExpired: (instruction: SessionInstruction) => SettleResult | Promise<SettleResult>;
  /** The expiry line's posts failed for an hour: logged and audited by the caller, then the file is deleted. */
  onGaveUp?: (instruction: SessionInstruction, name: string) => void | Promise<void>;
  onMalformed: (name: string) => void;
}

/**
 * Posts the expiry line for each instruction `sweepInbox` set aside and deletes its file only after
 * the post succeeded (DQ-36, T039): the same keep-until-posted rule as `drainOutbox`.
 */
export async function settleExpired(repoRoot: string, handlers: SettleExpiredHandlers, opts: DrainOptions = {}): Promise<void> {
  const dir = sessionInboxDir(repoRoot);
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.startsWith(EXPIRED_PREFIX) && n.endsWith(".json")).sort();
  } catch {
    return;
  }
  const failures = opts.failures ?? defaultFailures;
  pruneFailures(failures, dir, names);
  for (const name of names) {
    const path = join(dir, name);
    const instruction = readInstruction(path);
    if (!instruction) {
      try {
        unlinkSync(path);
      } catch {
        continue;
      }
      handlers.onMalformed(name);
      continue;
    }
    const pending = settleOne(
      path,
      () => handlers.onExpired(instruction),
      () => handlers.onGaveUp?.(instruction, name),
      failures,
      opts.now ?? Date.now,
    );
    if (pending) await pending;
  }
}
// [SCOPE 165 / T014] END

// [SCOPE 165 / T013] BEGIN — The Session Outbox: delivery receipts and replies from the hooks (FR-008, FR-011)
// [SCOPE 165 / T039] MODIFIED-BY — drainOutbox deletes a file only after its room post succeeded; one-hour give-up (DQ-36)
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

/** How long posts may keep failing before the file is given up (DQ-36, T039). */
export const POST_GIVE_UP_MS = 60 * 60 * 1000;

/**
 * What a handler answers: exactly `false` (or a throw / rejection) = the post failed, keep the file;
 * anything else, `undefined` included, = done. Loose on purpose, so a handler that only collects
 * (`(r) => list.push(r)`) still reads as a success.
 */
export type SettleResult = unknown;

export interface DrainHandlers {
  /** Posts the record; returns false (or throws / rejects) when the post failed. The file is kept until it does not. */
  onRecord: (rec: OutboxRecord) => SettleResult | Promise<SettleResult>;
  onMalformed: (name: string) => void;
  /** The record's posts failed for an hour: log and audit it here; the file is deleted right after. */
  onGaveUp?: (rec: OutboxRecord, name: string) => void | Promise<void>;
}

export interface DrainOptions {
  /** The clock, in epoch ms; injected by tests. */
  now?: () => number;
  /** When each file's posts first failed, by path. A caller that keeps one map keeps the clock across polls. */
  failures?: Map<string, number>;
}

/**
 * The give-up clock runs from a file's FIRST FAILED POST in this process, not from the file's
 * mtime: an agent that was down for two hours must still try a file once before it is given up. A
 * restart of the agent forgets the clock, so a file can be retried for more than one hour in total,
 * never less. A success removes the file, and its clock with it.
 */
const defaultFailures = new Map<string, number>();

function pruneFailures(failures: Map<string, number>, dir: string, names: string[]): void {
  const live = new Set(names.map((n) => join(dir, n)));
  for (const key of failures.keys()) if (dirname(key) === dir && !live.has(key)) failures.delete(key);
}

function isThenable<T>(v: T | Promise<T>): v is Promise<T> {
  return typeof v === "object" && v !== null && typeof (v as { then?: unknown }).then === "function";
}

function removeFile(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    /* gone already, or locked: a post that succeeded may then post again once (accepted, DQ-36) */
  }
}

/**
 * One file: run `attempt` (the room post). Success deletes the file; a failure keeps it and starts
 * the one-hour clock; a failure after the clock ran out runs `gaveUp` (log + audit) and deletes the
 * file. Returns a promise only when a handler did, so a synchronous handler completes synchronously.
 */
function settleOne(
  path: string,
  attempt: () => SettleResult | Promise<SettleResult>,
  gaveUp: () => void | Promise<void>,
  failures: Map<string, number>,
  now: () => number,
): void | Promise<void> {
  const failed = (): void | Promise<void> => {
    const t = now();
    const first = failures.get(path);
    if (first === undefined) {
      failures.set(path, t);
      return;
    }
    if (t - first < POST_GIVE_UP_MS) return;
    failures.delete(path);
    let g: void | Promise<void>;
    try {
      g = gaveUp();
    } catch {
      g = undefined; // the give-up record is best-effort; the file still goes
    }
    if (isThenable(g)) return g.then(() => removeFile(path), () => removeFile(path));
    removeFile(path);
  };
  const succeeded = (): void => {
    failures.delete(path);
    removeFile(path);
  };
  let r: SettleResult | Promise<SettleResult>;
  try {
    r = attempt();
  } catch {
    return failed();
  }
  if (isThenable(r)) {
    return r.then(
      (v) => (v === false ? failed() : succeeded()),
      () => failed(),
    );
  }
  if (r === false) return failed();
  succeeded();
}

/**
 * Reads every outbox file oldest first and hands each to `onRecord`. A file is deleted only after
 * its post succeeded (DQ-36, T039): a failed post leaves it for the next poll, and a file whose
 * posts failed for an hour is given up (`onGaveUp`) and deleted. Malformed files are deleted unrun,
 * as before. Files are tried independently, so one the room rejects never holds up the rest.
 * Callers must not run two drains of one folder at once (SessionLine guards with a flag).
 * With synchronous handlers the whole drain completes before the call returns.
 */
export async function drainOutbox(repoRoot: string, handlers: DrainHandlers, opts: DrainOptions = {}): Promise<void> {
  const dir = join(repoRoot, SESSION_OUTBOX_REL);
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json") && !n.startsWith(".")).sort();
  } catch {
    return;
  }
  const failures = opts.failures ?? defaultFailures;
  pruneFailures(failures, dir, names);
  for (const name of names) {
    const path = join(dir, name);
    let raw: string;
    try {
      raw = readFileSync(path, "utf-8");
    } catch {
      continue;
    }
    let parsed: ReturnType<typeof outboxSchema.safeParse> | null = null;
    try {
      parsed = outboxSchema.safeParse(JSON.parse(raw));
    } catch {
      parsed = null;
    }
    if (!parsed || !parsed.success) {
      try {
        unlinkSync(path);
      } catch {
        continue; // already gone: another drain reported it
      }
      handlers.onMalformed(name);
      continue;
    }
    const rec = parsed.data;
    const pending = settleOne(path, () => handlers.onRecord(rec), () => handlers.onGaveUp?.(rec, name), failures, opts.now ?? Date.now);
    if (pending) await pending;
  }
}

/** True when the outbox folder exists; the poll skips the read otherwise. */
export function outboxExists(repoRoot: string): boolean {
  return existsSync(join(repoRoot, SESSION_OUTBOX_REL));
}
// [SCOPE 165 / T013] END
