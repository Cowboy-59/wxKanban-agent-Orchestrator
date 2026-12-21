/**
 * SPEC-165 — the Room Session Line, the Project Agent's half. The room's `summary`, `current work`,
 * `help` and `session <text>` are answered here; the local session answers the first three from
 * disk through the same builders (command-lane.ts), so room and local read alike.
 *
 * `summary` and `current work` come from the SPEC-155 rolling summary (masked, capped), which the
 * agent also keeps on disk for the local answer. `session <text>` writes one Session Instruction
 * (session-inbox.ts). Allow remote is re-read before each command, cached at most 60 seconds.
 * Every Session Instruction outcome writes one server audit row; no instruction text ever leaves
 * this machine except as the masked reply in the room.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import pino, { type DestinationStream, type Logger } from "pino";
import { z } from "zod";
import { formatCommandList, resolveCommand, sessionText } from "./command-set";
import { redactSecrets } from "./redact";
import type { SessionSummaryState } from "./session-summary";
import {
  drainOutbox,
  expiryLine,
  maskAndCap,
  NO_SESSION_LINE,
  outboxExists,
  readSessionState,
  sessionOpen,
  settleExpired,
  sweepInbox,
  writeInstruction,
  type OutboxRecord,
  type SessionState,
  formatReply,
} from "./session-inbox";

// [SCOPE 165 / T005] BEGIN — summary and current work: one builder for the room and the local session (FR-001, FR-002)
/** The masked rolling summary the agent keeps on disk, so the local answer works with the agent down. */
export const SESSION_SUMMARY_REL = join(".wxai", "session-summary.json");
export const SUMMARY_MAX = 1500;
export const LAST_ENTRY_MAX = 500;

export const SUMMARY_SHARING_OFF = "no summary — status sharing is off on this machine";
export const SUMMARY_NONE = "no summary yet";
export const CURRENT_WORK_SHARING_OFF = "no current work — status sharing is off on this machine";

const summarySnapshotSchema = z.object({
  summary: z.string(),
  lastEntry: z.string(),
  blockers: z.array(z.string()),
  summaryAt: z.string().nullable(),
});

/** Writes the tracker's state for the local answer. Already masked by the tracker; masked again here. Never throws. */
export function writeSummarySnapshot(repoRoot: string, state: SessionSummaryState): void {
  const file = join(repoRoot, SESSION_SUMMARY_REL);
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    const masked: SessionSummaryState = {
      summary: maskAndCap(state.summary, SUMMARY_MAX),
      lastEntry: maskAndCap(state.lastEntry, LAST_ENTRY_MAX),
      blockers: state.blockers.map((b) => redactSecrets(b).text),
      summaryAt: state.summaryAt,
    };
    writeFileSync(tmp, `${JSON.stringify(masked, null, 2)}\n`, "utf-8");
    renameSync(tmp, file);
  } catch {
    /* the local answer then reads the older snapshot, or "no summary yet" */
  }
}

/** The snapshot, or null when there is none. Never throws. */
export function readSummarySnapshot(repoRoot: string): SessionSummaryState | null {
  try {
    const parsed = summarySnapshotSchema.safeParse(JSON.parse(readFileSync(join(repoRoot, SESSION_SUMMARY_REL), "utf-8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Is status sharing on for this machine? The agent's spawn switch (WXKANBAN_SHARE_STATUS=0 is off)
 * and the workspace setting `wxkanban.projectAgent.shareStatus` (default on), the one the
 * session-feed hook reads. Either off means off.
 */
export function sessionSharingOn(repoRoot: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.WXKANBAN_SHARE_STATUS === "0") return false;
  try {
    const raw = readFileSync(join(repoRoot, ".vscode", "settings.json"), "utf-8");
    const v = (JSON.parse(raw) as Record<string, unknown>)["wxkanban.projectAgent.shareStatus"];
    return v !== false;
  } catch {
    return true;
  }
}

export interface SessionAnswerInput {
  sharing: boolean;
  summary: SessionSummaryState | null;
  state: SessionState | null;
}

/** `summary` (FR-001): the rolling summary, at most 1,500 characters, masked a second time. */
export function summaryLines(input: SessionAnswerInput): string[] {
  if (!input.sharing) return [SUMMARY_SHARING_OFF];
  const text = input.summary?.summary.trim();
  if (!text) return [SUMMARY_NONE];
  return [maskAndCap(text, SUMMARY_MAX)];
}

function hhmm(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * `current work` (FR-002): the session's state first ("Session idle" when idle), then the last
 * entry (at most 500 characters) with its time, then the open blockers. No state file reads idle.
 */
export function currentWorkLines(input: SessionAnswerInput): string[] {
  if (!input.sharing) return [CURRENT_WORK_SHARING_OFF];
  const working = input.state?.state === "working";
  const head = working ? "Session working" : "Session idle";
  const entry = input.summary?.lastEntry.trim();
  const at = hhmm(input.summary?.summaryAt);
  const lines = [entry ? `${head} — last entry${at ? ` ${at}` : ""}: ${maskAndCap(entry, LAST_ENTRY_MAX)}` : `${head} — no entry yet`];
  const blockers = (input.summary?.blockers ?? []).map((b) => redactSecrets(b).text.trim()).filter(Boolean);
  lines.push(blockers.length ? `Open blockers: ${blockers.join("; ")}` : "Open blockers: none");
  return lines;
}

/** The same answers, read from disk: the local session, agent up or down. */
export function sessionAnswerFromDisk(repoRoot: string, env: NodeJS.ProcessEnv = process.env): SessionAnswerInput {
  return { sharing: sessionSharingOn(repoRoot, env), summary: readSummarySnapshot(repoRoot), state: readSessionState(repoRoot) };
}
// [SCOPE 165 / T005] END

// [SCOPE 165 / T004] BEGIN — help: the one command list, nothing added by hand (FR-012)
/** The one closing line of the room's `help`. `undefined`: the server could not be asked. */
export function allowRemoteLine(allowRemote: boolean | undefined): string {
  if (allowRemote === undefined) return "Allow remote: could not be checked just now.";
  return allowRemote ? "Allow remote is on." : "Allow remote is off.";
}

/**
 * The room's `help`: exactly the lines `agent-command.mjs --list` prints, from command-set.ts, then
 * one line stating Allow remote. Locally `help` equals `--list` (the local session is not gated).
 */
export function helpLines(allowRemote?: boolean | undefined, withAllowRemote = false): string[] {
  const list = formatCommandList();
  return withAllowRemote ? [...list, allowRemoteLine(allowRemote)] : list;
}
// [SCOPE 165 / T004] END

// [SCOPE 165 / T015] BEGIN — The Allow remote gate: re-read before each command, cached at most 60 seconds (FR-010)
export const ALLOW_REMOTE_CACHE_MS = 60_000;
export const REFUSED_ALLOW_REMOTE_LINE = "Cannot execute — Allow remote is turned off";
export const UNCHECKED_ALLOW_REMOTE_LINE = "Cannot execute — Allow remote could not be checked just now. Try again in a minute.";

export class AllowRemoteGate {
  private cached?: { value: boolean; at: number };

  constructor(
    private readonly fetchAllowRemote: () => Promise<boolean>,
    private readonly now: () => number = Date.now,
    private readonly maxAgeMs: number = ALLOW_REMOTE_CACHE_MS,
  ) {}

  /** true / false from the server, at most `maxAgeMs` old; undefined when it could not be asked. */
  async check(): Promise<boolean | undefined> {
    const t = this.now();
    if (this.cached && t - this.cached.at < this.maxAgeMs) return this.cached.value;
    try {
      const value = await this.fetchAllowRemote();
      this.cached = { value, at: t };
      return value;
    } catch {
      this.cached = undefined;
      return undefined;
    }
  }
}
// [SCOPE 165 / T015] END

// [SCOPE 165 / T016] BEGIN — The audit body the agent sends; the server route accepts exactly these (FR-011)
// [SCOPE 165 / T039] MODIFIED-BY — outcome post_failed: a reply or expiry line given up after an hour of failed posts (DQ-36)
export type SessionAuditBody =
  | { action: "agent.session.instruction"; outcome: "delivered" | "expired" | "refused_allowremote" | "post_failed"; senderUserId: string }
  | { action: "agent.status.read"; command: "summary" | "current work"; senderUserId: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A room user id the audit route takes; anything else is not sent. */
export function auditableSender(id: string | undefined): string | null {
  return id && UUID.test(id) ? id.toLowerCase() : null;
}
// [SCOPE 165 / T016] END

// [SCOPE 165 / T009] BEGIN — The Session Line: the room's four commands, the outbox poll and the 4-hour sweep (FR-004, FR-008, FR-009)
// [SCOPE 165 / T033] MODIFIED-BY — timers catch a failed post (DQ-35)
// [SCOPE 165 / T039] MODIFIED-BY — outbox and expiry files are deleted only after their post succeeded; one poll or sweep at a time (DQ-36)
export const SENT_TO_SESSION_LINE = "Sent to the session";
export const SESSION_NEEDS_TEXT_LINE = "session needs text: session <text>. Nothing was sent.";
export const SESSION_NEEDS_SENDER_LINE = "session needs a person's message in the room: the sender could not be identified. Nothing was sent.";
export const OUTBOX_POLL_MS = 1_000;
export const SWEEP_MS = 60_000;

export function createSessionLineLogger(dest?: DestinationStream): Logger {
  return pino(
    { base: { component: "session-line" }, timestamp: pino.stdTimeFunctions.isoTime },
    dest ?? pino.destination({ dest: 2, sync: true }),
  );
}

export interface SessionLineSender {
  /** The room message's author id; never read from the text. */
  authorId?: string;
  /** The room message's display name. */
  name: string;
}

export interface SessionLineOptions {
  repoRoot: string;
  /** Resolves to `false` (or rejects) when the room post failed; anything else counts as posted (T039). */
  post: (text: string) => Promise<unknown>;
  gate: AllowRemoteGate;
  /** The tracker's current state; null when sharing never produced one. */
  summary: () => SessionSummaryState | null;
  /** The audit client; best-effort, never throws into the caller. */
  audit: (body: SessionAuditBody) => Promise<void>;
  logger?: Logger;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  pidAlive?: (pid: number) => boolean;
  pollMs?: number;
  sweepMs?: number;
}

export class SessionLine {
  private pollTimer?: ReturnType<typeof setInterval>;
  private sweepTimer?: ReturnType<typeof setInterval>;
  /** A poll or sweep still running: the timers skip a tick rather than post a file twice (T039). */
  private polling = false;
  private sweeping = false;
  /** When each kept file's posts first failed; the one-hour give-up clock (session-inbox.ts). */
  private readonly failures = new Map<string, number>();

  constructor(private readonly opts: SessionLineOptions) {}

  private get log(): Logger | undefined {
    return this.opts.logger;
  }

  private now(): Date {
    return (this.opts.now ?? (() => new Date()))();
  }

  /** True when the text is one of the four commands; the answer is posted asynchronously. */
  handle(text: string, sender: SessionLineSender): boolean {
    const name = resolveCommand(text)?.name;
    if (name !== "summary" && name !== "current work" && name !== "help" && name !== "session") return false;
    void this.answer(name, text, sender).catch((err: unknown) => {
      this.log?.error({ event: "answer-failed", command: name, err: (err as Error).message }, "session line answer failed");
    });
    return true;
  }

  /** One command's whole answer. Exposed for tests. */
  async answer(name: "summary" | "current work" | "help" | "session", text: string, sender: SessionLineSender): Promise<void> {
    const allowRemote = await this.opts.gate.check();
    if (name === "help") {
      await this.opts.post(helpLines(allowRemote, true).join("\n"));
      return;
    }
    const senderUserId = auditableSender(sender.authorId);
    if (allowRemote !== true) {
      await this.opts.post(allowRemote === false ? REFUSED_ALLOW_REMOTE_LINE : UNCHECKED_ALLOW_REMOTE_LINE);
      this.log?.info({ event: "refused", command: name, allowRemote: allowRemote ?? "unknown" }, "session line command refused");
      if (name === "session" && allowRemote === false && senderUserId) {
        await this.audit({ action: "agent.session.instruction", outcome: "refused_allowremote", senderUserId });
      }
      return;
    }
    if (name === "summary" || name === "current work") {
      const input: SessionAnswerInput = {
        sharing: sessionSharingOn(this.opts.repoRoot, this.opts.env),
        summary: this.opts.summary(),
        state: readSessionState(this.opts.repoRoot),
      };
      await this.opts.post((name === "summary" ? summaryLines(input) : currentWorkLines(input)).join("\n"));
      if (senderUserId) await this.audit({ action: "agent.status.read", command: name, senderUserId });
      return;
    }
    await this.send(sessionText(text) ?? "", sender, senderUserId);
  }

  /** `session <text>` (FR-004): one instruction file, then "Sent to the session" or the hold line (FR-009). */
  private async send(body: string, sender: SessionLineSender, senderUserId: string | null): Promise<void> {
    if (!body) {
      await this.opts.post(SESSION_NEEDS_TEXT_LINE);
      return;
    }
    if (!senderUserId) {
      await this.opts.post(SESSION_NEEDS_SENDER_LINE);
      return;
    }
    let id: string;
    try {
      id = writeInstruction(this.opts.repoRoot, { text: body, senderUserId, senderName: sender.name }, this.now()).id;
    } catch (err) {
      this.log?.error({ event: "write-failed", err: (err as Error).message }, "session instruction not written");
      await this.opts.post("The instruction could not be written on this machine. Nothing was sent.");
      return;
    }
    const open = sessionOpen(this.opts.repoRoot, this.opts.pidAlive);
    this.log?.info({ event: "queued", instructionId: id, sessionOpen: open }, "session instruction queued");
    await this.opts.post(open ? SENT_TO_SESSION_LINE : NO_SESSION_LINE);
  }

  private async audit(body: SessionAuditBody): Promise<void> {
    try {
      await this.opts.audit(body);
    } catch (err) {
      this.log?.warn({ event: "audit-failed", action: body.action, err: (err as Error).message }, "session line audit not sent");
    }
  }

  /** The room post as a success flag: `false` or a throw is a failed post, anything else posted. */
  private async posted(text: string, event: "outbox-poll-failed" | "sweep-failed"): Promise<boolean> {
    try {
      return (await this.opts.post(text)) !== false;
    } catch (err) {
      // Same events and messages as the timers' own catch (DQ-35); the file stays for the next run.
      this.log?.warn({ event, err: (err as Error).message }, event === "sweep-failed" ? "session sweep failed" : "session outbox poll failed");
      return false;
    }
  }

  /** A file whose posts failed for an hour: logged, audited `post_failed`, then deleted by the drain (DQ-36). */
  private async gaveUp(kind: string, instructionId: string, senderUserId: string): Promise<void> {
    this.log?.warn({ event: "post-given-up", kind, instructionId }, "session post given up after an hour of failures");
    const sender = auditableSender(senderUserId);
    if (sender) await this.audit({ action: "agent.session.instruction", outcome: "post_failed", senderUserId: sender });
  }

  /**
   * Drains the outbox once: a delivery is audited, a reply is posted (FR-008, FR-011). A file goes
   * only after its post succeeded; a failed post is retried on the next poll (T039). Exposed for tests.
   */
  async pollOutbox(): Promise<void> {
    if (this.polling || !outboxExists(this.opts.repoRoot)) return;
    this.polling = true;
    try {
      await drainOutbox(
        this.opts.repoRoot,
        {
          onRecord: async (rec) => {
            if (rec.kind === "delivered") {
              this.log?.info({ event: "delivered", instructionId: rec.instructionId }, "session instruction delivered");
              const senderUserId = auditableSender(rec.senderUserId);
              if (senderUserId) await this.audit({ action: "agent.session.instruction", outcome: "delivered", senderUserId });
              return true;
            }
            const ok = await this.posted(formatReply(rec), "outbox-poll-failed");
            if (ok) this.log?.info({ event: "reply", instructionId: rec.instructionId, pushRefused: rec.pushRefused === true }, "session reply posted");
            return ok;
          },
          onMalformed: (name) => this.log?.warn({ event: "malformed", file: name, where: "outbox" }, "malformed session outbox file deleted unrun"),
          onGaveUp: (rec) => this.gaveUp(rec.kind, rec.instructionId, rec.senderUserId),
        },
        { now: () => this.now().getTime(), failures: this.failures },
      );
    } finally {
      this.polling = false;
    }
  }

  /**
   * Takes what nobody took within 4 hours out of the Inbox, then posts one expiry line and writes one
   * audit row each (FR-009). The file stays until its line is posted; a failed post is retried on the
   * next sweep and given up after an hour (T039). Exposed for tests.
   */
  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      sweepInbox(this.opts.repoRoot, this.now(), {
        onExpired: () => undefined, // settled below, once each, from the set-aside file
        onMalformed: (name) => this.log?.warn({ event: "malformed", file: name, where: "inbox" }, "malformed session instruction deleted unrun"),
      });
      await settleExpired(
        this.opts.repoRoot,
        {
          onExpired: async (i) => {
            const ok = await this.posted(expiryLine(i), "sweep-failed");
            if (!ok) return false;
            this.log?.info({ event: "expired", instructionId: i.id }, "session instruction expired");
            const senderUserId = auditableSender(i.senderUserId);
            if (senderUserId) await this.audit({ action: "agent.session.instruction", outcome: "expired", senderUserId });
            return true;
          },
          onGaveUp: (i) => this.gaveUp("expired", i.id, i.senderUserId),
          onMalformed: (name) => this.log?.warn({ event: "malformed", file: name, where: "inbox" }, "malformed expired session instruction deleted unrun"),
        },
        { now: () => this.now().getTime(), failures: this.failures },
      );
    } finally {
      this.sweeping = false;
    }
  }

  start(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(
      () =>
        void this.pollOutbox().catch((err: unknown) => {
          this.log?.warn({ event: "outbox-poll-failed", err: (err as Error).message }, "session outbox poll failed");
        }),
      this.opts.pollMs ?? OUTBOX_POLL_MS,
    );
    this.pollTimer.unref?.();
    this.sweepTimer = setInterval(
      () =>
        void this.sweep().catch((err: unknown) => {
          this.log?.warn({ event: "sweep-failed", err: (err as Error).message }, "session sweep failed");
        }),
      this.opts.sweepMs ?? SWEEP_MS,
    );
    this.sweepTimer.unref?.();
    void this.sweep().catch((err: unknown) => {
      this.log?.warn({ event: "sweep-failed", err: (err as Error).message }, "session sweep failed");
    });
  }

  stop(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.pollTimer = undefined;
    this.sweepTimer = undefined;
  }
}
// [SCOPE 165 / T009] END
