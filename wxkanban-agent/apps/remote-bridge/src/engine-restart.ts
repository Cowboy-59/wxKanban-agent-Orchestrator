import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// The clean restart at a task boundary, on the Project Agent's side (SPEC-093 FR-025).
//
// The Context Engine's Stop hook, inside the session, decides that a restart is due and leaves a
// request in this session's own folder in the developer's profile. Here that request is read after
// the turn and carried out. It can say "restart now" and nothing else: the new session starts with
// the launcher's own options, never with anything from a file, and its session-start hook puts the
// state back.

// [SCOPE 093 / T030] BEGIN — the engine's side and the bridge's side, as this file uses them
export interface RestartRequest {
  at: number;
  /** Percent of the context window in use. */
  fill: number;
  mode: "auto" | "ask";
}

export interface RestartEngine {
  readRequest(root: string, sessionId: string): RestartRequest | null;
  takeRequest(root: string, sessionId: string): RestartRequest | null;
}

export interface RestartHost {
  root(): string;
  session(): { id: string | undefined; activity?: number } | undefined;
  /** No turn, gate, handoff, triage or Autopilot run, and not shutting down. */
  idle(): boolean;
  /** Stop this session and start a fresh one with the same options. */
  restart(): void;
  post(text: string): void;
  log(line: string): void;
  loadEngine?: (root: string) => Promise<RestartEngine | null>;
  quietMs?: number;
}
// [SCOPE 093 / T030] END

// [SCOPE 093 / T030] BEGIN — a message sent during a turn may still wait inside the SDK when the turn ends; it starts its turn within this time
export const RESTART_QUIET_MS = 5_000;
export const RESTART_YES = "restart yes";
// [SCOPE 093 / T030] END

// [SCOPE 093 / T030] BEGIN — load the engine of the project the agent runs in; a project without it gets no restarts
// The Function-built import stays a real import() in this CommonJS kit, as in sdk-loader.ts and triage-run.ts.
const importEsm = new Function("specifier", "return import(specifier);") as (specifier: string) => Promise<RestartEngine>;

export async function loadRestartEngine(root: string): Promise<RestartEngine | null> {
  const file = join(root, "_wxAI", "engine", "restart.mjs");
  return existsSync(file) ? importEsm(pathToFileURL(file).href) : null;
}
// [SCOPE 093 / T030] END

// [SCOPE 093 / T030] BEGIN — carries out one session's restart request, by itself or after a person's yes
// MODIFIED-BY [SCOPE 093 / T040] — an error in the timer is logged, never thrown into the Project Agent process
export class EngineRestart {
  private timer?: ReturnType<typeof setTimeout>;
  private engine?: RestartEngine;
  /** The session a question was asked about; the question dies with the request it is about. */
  private askedFor?: string;

  constructor(private readonly host: RestartHost) {}

  /** After a turn that ended well. Never throws: a failed restart leaves the session as it is. */
  async turnEnded(): Promise<void> {
    clearTimeout(this.timer);
    this.askedFor = undefined;
    const before = this.host.session();
    const id = before?.id;
    if (!before || !id) return;
    const activity = before.activity;
    try {
      const engine = await (this.host.loadEngine ?? loadRestartEngine)(this.host.root());
      if (!engine?.readRequest(this.host.root(), id)) return;
      this.engine = engine;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.quiet(before, id, activity), this.host.quietMs ?? RESTART_QUIET_MS);
      this.timer.unref?.();
    } catch (err) {
      this.host.log(`[engine] restart request not read: ${(err as Error).message}`);
    }
  }

  private quiet(before: object, id: string, activity: number | undefined): void {
    try {
      const now = this.host.session();
      if (now !== before || now.activity !== activity || !this.host.idle()) return;
      const request = this.engine?.readRequest(this.host.root(), id);
      if (!request) return;
      if (request.mode === "auto") {
        this.carryOut(id);
        return;
      }
      this.askedFor = id;
      this.host.post(`Context is ${request.fill}% full and a task is done. Reply "${RESTART_YES}" to restart the session with a clean context; its state is put back. Anything else goes on as usual.`);
    } catch (err) {
      this.host.log(`[engine] restart not carried out: ${(err as Error).message}`);
    }
  }

  /** Is this message the yes to a question asked here? Only then does it count as an answer. */
  isYes(text: string): boolean {
    return this.askedFor !== undefined && this.askedFor === this.host.session()?.id && text.trim().toLowerCase() === RESTART_YES;
  }

  /** A checked person said yes. */
  confirmed(): void {
    const id = this.askedFor;
    if (!id || id !== this.host.session()?.id) return;
    if (!this.host.idle() || !this.carryOut(id)) this.host.post("Not restarted: the session has gone on with other work.");
  }

  private carryOut(id: string): boolean {
    this.askedFor = undefined;
    try {
      // Taken first, so one request can never restart twice.
      const request = this.engine?.takeRequest(this.host.root(), id);
      if (!request) return false;
      this.host.restart();
      this.host.post(`Context was ${request.fill}% full and a task was done: the session was restarted with a clean context, and its state is put back.`);
      return true;
    } catch (err) {
      this.host.log(`[engine] restart not carried out: ${(err as Error).message}`);
      return false;
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
  }
}
// [SCOPE 093 / T030] END
