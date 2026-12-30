# Context Engine status — shape, version 1

The status of one session: how full its context is, what was trimmed, which areas are loaded, the
switches, and a waiting restart. It is the **only** engine interface another program, such as the
wxKanban IDE, may read (SCOPE-093 FR-029). It is made by `status.mjs`; this file describes it.

## Two ways to read it, one shape

| Way | Use it for |
|---|---|
| `node _wxAI/engine/cli.mjs status --json [--session <id>] [--root <dir>]` | The state right now. Worked out at that moment, so it is always right |
| The file named in `file` | Watching. Written after a trim, an area load, a compaction, a session start and the end of a turn, while the engine is on |

Both are for reading only: nothing in the engine takes an order from the file. To change a switch, run
`cli.mjs on` or `off`. The status is made with no network call and no model call. It holds names, sizes
and paths, never the content of an output.

Without `--session` the command takes the current session, or else the last one started in this folder.
When there is none, it ends with exit code 1 and a message on standard error. A wrong option gives exit
code 2. `cli.mjs status` without `--json` prints text for people; do not parse it.

The file is not written while the engine is off, so it can still say "on" after a switch. When the
switch state matters, use the command.

## Fields

| Field | Type | Meaning |
|---|---|---|
| `version` | number | The version of this shape: `1` |
| `updated` | number | When this was worked out, in milliseconds since 1970 |
| `project` | string | Path of the working tree |
| `session` | string | Session id |
| `file` | string | Path of this session's status file. It may not exist yet |
| `transcript` | string or null | Path of the session's transcript; null when not known yet |
| `engine` | object | `state`: `"on"` or `"off"`. `offBy`: null, `"project"`, `"session"` or `"environment"` |
| `trim` | object | `state`: `"on"` or `"off"`. `offBy`: as for `engine`, or `"tamper"` (engine files differ from the kit release) or `"probe"` (this Claude Code cannot replace a tool result) |
| `fill` | object or null | `tokens` in the context, `window` in tokens, `percent` as a whole number. Null when nothing was counted yet, as right after a compaction |
| `trimmed` | array | The session's trimmed outputs, oldest first; see below |
| `areas` | array | The areas now in the main context: `name`, and `size` in characters |
| `restart` | object or null | A clean restart that waits: `at` (milliseconds since 1970), `fill` (percent), `mode` (`"auto"` or `"ask"`). Null when none waits |

One entry of `trimmed`:

| Field | Type | Meaning |
|---|---|---|
| `at` | number | When, in milliseconds since 1970 |
| `kind` | string | `"read"`, `"bash"` or `"grep"` |
| `before`, `after` | number | Size before and after the trim, in characters |
| `path` | string | The saved original. An output whose original was removed is not listed |

Four characters are about one token.

## Example

```json
{
  "version": 1,
  "updated": 1798400000000,
  "project": "/home/dev/shop",
  "session": "0b7c1f3e-0000-4000-8000-000000000000",
  "file": "/home/dev/.wxai/engine/<repo-id>/sessions/<session>/status.json",
  "transcript": "/home/dev/.claude/projects/<project>/<session>.jsonl",
  "engine": { "state": "on", "offBy": null },
  "trim": { "state": "on", "offBy": null },
  "fill": { "tokens": 84000, "window": 200000, "percent": 42 },
  "trimmed": [
    { "at": 1798399000000, "kind": "bash", "before": 61200, "after": 9800, "path": "/home/dev/.wxai/engine/<repo-id>/sessions/<session>/originals/<call>.txt" }
  ],
  "areas": [{ "name": "server", "size": 4300 }],
  "restart": null
}
```

## Versions

- A new field may be added within a version. A reader ignores fields it does not know.
- A field that changes its meaning or goes away raises `version`. A reader that meets a version it does
  not know shows nothing rather than guess.

| Version | Change |
|---|---|
| 1 | First version |
