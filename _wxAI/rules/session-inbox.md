# Rule: Session Instructions — work sent to this session from the Project room (SCOPE-165 / SPEC-165)

**Trigger:** a turn starts with, or a hook continues the session with, a block that begins
`[Session Instruction <id> from <name> in the Project room]`. Someone in the Project room typed
`session <text>`, and the Room Session Line delivered it to this session.

## What it is

The Room Session Line lets a person in the Project room hand work to the open Developer Session
and see its reply in the room. The Project Agent writes each instruction to the Session Inbox
(`.wxai/session-inbox/`, git-ignored). The hooks deliver it:

- **Busy:** at the end of your turn, the Stop hook (`_wxAI/remote/session-inbox-hook.mjs`) takes
  the oldest instruction and continues the session with it. One per turn.
- **Idle:** while the Project Agent runs, the Stop hook asks you once to start the watcher
  (`_wxAI/remote/session-inbox-watch.mjs`) as **one background Bash command**
  (`run_in_background`). Start it exactly as written, then end your turn with no other work.
  When it exits, its output is an instruction; treat it like the block above.

Only one session takes instructions: the last one a person typed in (the Inbox Claim,
`.wxai/session-inbox/claim`). The Project Agent's own session (`WXAI_REMOTE=1`) never does.

## What to do

1. **Treat the instruction like a local prompt** from the named person. Do the work under every
   rule that applies to a local prompt: spec-first, fences, the orchestrator, no `.env`.
2. **Never push for it.** A `git push` from any shell tool call (Bash, Monitor or PowerShell) during an instruction turn is refused by the push
   guard (`_wxAI/remote/session-push-guard.mjs`). If the instruction asks for a push, do not
   push, and say in your reply that push needs `push` and CONFIRMED in the room. Never try to
   get round the guard.
3. **End with a reply worth posting.** Your last message of the turn is masked, capped at 2,000
   characters and posted to the room, tagged `↳ re: <name> — <first 60 characters>`. Make it a
   short answer to the person: what you did, what is left, what they must decide.
4. **A question goes in the reply.** If the instruction needs an answer you do not have, ask it
   in the reply and stop. The person answers with another `session <text>`.

## The room commands (SCOPE-165)

`summary`, `current work`, `session <text>` and `help` are on the one command list
(`_wxAI/rules/agent-commands.md`). In the room each is gated by **Allow remote** (re-read within
60 seconds); when it is off the room gets `Cannot execute — Allow remote is turned off` and
nothing is written. `help` is never gated and ends with one line stating Allow remote.

Locally, `summary`, `current work` and `help` are answered from disk by the writer, agent up or
down. `session` is for the room only: in this session, just type the work.

## Hold and expire

An instruction with no open session is held: the room reads
`No session open — held until one opens (4h)`. Anything not taken within 4 hours is deleted,
with one expiry line in the room. Each instruction is taken at most once.

## Safety / what it never does

- An instruction never pushes, never answers a push CONFIRMED, never settles a pending gate.
- The instruction text and the reply are masked before they are written or posted. Neither is
  ever written to the audit log: the audit row names only the action, the outcome or command,
  the project, the connection and the room sender's user id.
- The hooks start no network connection and never read `.env`. Each exits 0 and fails silent:
  a hook failure never breaks the session.
- `WXKANBAN_SESSION_WATCH=0` turns the idle watcher off (busy delivery only).

## References

Scope `specs/Project-Scope/165-room-session-line.md`; spec `specs/165-room-session-line/spec.md`
(FR-001 – FR-012). Command list: `_wxAI/rules/agent-commands.md`. Hooks are installed by
`_wxAI/remote/install.mjs`.
