# Rule — Context Engine (SCOPE-093 / FR-015 to FR-029)

**Read this when** you see a line that starts with `Context engine:` or `[Trimmed by the context engine`,
when the developer asks to switch the engine on or off, to restore or wipe trimmed output, or to install
it for every repo, or when you change a file under `_wxAI/engine/`.

## What it does

The engine is a set of Claude Code hooks and scripts in `_wxAI/engine/`. It keeps a session's context
small. It is on by default in every session of a project that has the kit. It runs on this machine only:
no network call and no model call. It never switches off, delays or blocks Claude Code's automatic
compaction.

| When | What happens |
|---|---|
| A session starts, resumes, is cleared or compacted | The engine checks its own files, then puts the state file back |
| A Read or Bash result is over 20,000 characters | It is replaced by a shortened one with one marker line; the exact original is saved |
| A Grep result is over 20,000 characters | Nothing: Claude Code saves it itself and shows a preview. The engine shortens Grep only between a lower `trimLimit` and that size |
| One file is read in ranges more than 6 times in a session | The next ranged read is refused once; the same request sent again goes through |
| A session first touches a file of an area | The area's digest and rules are added, once. Only when the owner has approved the area map |
| Before a compaction | The state file is written and a summary instruction is added |
| A turn ends that finished a task, with the context at 50% or more | The state file is written and a clean restart is asked for |

The state file is `.claude/resume/engine-state.json`: names and counts only. When it disagrees with
another note about the same fact, the state file is right. Never copy it to the board, the room or a
helper's prompt.

## Commands

Run them from the project root. In a repo without the kit, a global install has the same `cli.mjs` in
`<profile>/wxkanban/_wxAI/engine/`.

| Command | What it does |
|---|---|
| `node _wxAI/engine/cli.mjs status` | On or off, how full the context is, trimmed outputs, loaded areas, a waiting restart |
| `node _wxAI/engine/cli.mjs status --json` | The same as data; the shape is in `_wxAI/engine/STATUS.md` |
| `node _wxAI/engine/cli.mjs weekly` | The last 7 days: tokens trimmed, restores, compactions, restarts, engine on against off. `--json` for data |
| `node _wxAI/engine/cli.mjs off` / `on` | The switches, below |
| `node _wxAI/engine/cli.mjs wipe` | Removes this project's saved originals |
| `node _wxAI/engine/cli.mjs state --next "<step>"` | Records a fact in the state file; also `--work`, `--done`, `--decision`, `--failed`. With no option it shows the state |
| `node _wxAI/engine/cli.mjs brief --kind search --task "<text>"` | Builds a helper's brief; `--kind code` for a helper that writes code |
| `node _wxAI/engine/cli.mjs build-digest <spec number>` | Builds the digest of a scope |
| `node _wxAI/engine/cli.mjs build-map` | Builds the area map. It has no effect until the owner approves it in the decision ledger |
| `node _wxAI/engine/cli.mjs build-map --rule <area>=<path>` | The same, and puts a rule file on an area, below |
| `node _wxAI/engine/install-global.mjs` | Installs the engine for every repo, below |

## Rules in areas

A rule on an area arrives with the area's digest, as text, or as a path to read when both do not fit in
9,000 characters. Move only a rule whose trigger is a place in the code, one at a time, and never a
mandatory one. Keep its pointer in `CLAUDE.md`: without an approved map nothing loads.

A later `build-map` keeps the rules. To take a rule off, delete it from the area's `rules` in
`.wxai/area-map.json` and run `build-map`. Every such change gives a new fingerprint, and **no area loads
until the owner approves it** in the decision ledger. Never write that approval yourself.

## The switches

The engine is on unless one of these says off. An "on" in one place never overrides an "off" in another.

| To switch off | Command |
|---|---|
| The engine, for this project | `cli.mjs off` |
| The engine, for this session | `cli.mjs off --session`, or start Claude Code with `WXAI_ENGINE=off` |
| The trim alone, for this project | `cli.mjs off --trim` |
| The trim alone, for this session | `cli.mjs off --trim --session` |

`on` with the same options switches back on. The next session starts with the engine on unless the
project switch is off. Switch only when the developer asks. Each change is one row in the local engine
log, with the account name.

The limits are set by hand in `.wxai/engine.json` and none changes by itself: `trimLimit` (20000),
`rangedReadBudget` (6), `restartLevel` (50, percent), `restart` (`auto` or `ask`), `contextWindow` (tokens).

## The marker, and how to restore

A shortened result carries one line that starts with `[Trimmed by the context engine.` It says which
lines are missing, how many, and where the exact original is saved.

1. Looking for something: Grep the saved original first. When the marker names another file to
   search (a read that Claude Code itself cut short), Grep that file instead.
2. Then Read only the lines around the match, with `offset` and `limit`.
3. Do not page through the original in ranges, and do not run the command again to see the rest.

A read of a saved original is never trimmed. Never trimmed either: a line range you asked for, a refusal,
a permission message and error text. The originals are outside the project, in
`~/.wxai/engine/<repo-id>/sessions/<session-id>/originals/`, so Claude Code may ask the developer for
permission to read there. The engine adds no permission rule of its own.

## Originals and wipe

Originals are exact copies and are **not** scrubbed: a secret that a command printed is in there. Only
the developer's own account can read them. They stay after the session ends, so a resumed session can
still restore, and go once Claude Code has removed the session's transcript. `wipe` removes them now, for
all sessions and worktrees of the project; a restore is not possible after that. It also lists folders of
repos that no longer exist, and does not remove those.

A session's small files (trimmed sizes and paths, switches, status; no output content) go at the same time
as its originals, but only after `weekly` has counted the session. Without a `weekly` run they stay. The
session's folder stays, because `weekly` reads its name. `wipe` does not remove the small files.

## The notices

- **`... engine file(s) differ from the kit release ... The trim is off for this session.`** An engine
  file was changed, added or removed. Tell the developer. The fix is a kit reinstall. In the kit's own
  source repo, after a change you meant to make: `node _wxAI/engine/cli.mjs rebuild-hashes`. There is no
  way to exempt a file. Never rebuild the list to silence a notice you cannot explain.
- **A line that names a hook behavior that stopped working.** A Claude Code release changed something the
  engine needs. When tool results can no longer be replaced, whole-file reads over the limit are refused,
  and you are told a file to send long command output to. That is advice: the engine never rewrites a
  command.
- **`Context engine is off ...`** A switch is off; the line says which one and how to switch it on.
- **`an older snapshot-before-compaction hook is still in your global Claude settings`** The developer
  can remove that hook. The engine does not.

## The clean restart

It is asked for only after a finished task, with nothing running, and only when the state file holds the
next step. So record the next step before you end a task (`cli.mjs state --next "<step>"`). Under the
Project Agent the restart happens by itself, unless `restart` is `ask`. Anywhere else the developer is
asked to type `/clear`, and the state is put back after it.

With the engine on, the engine handles context pressure and rescue-tokens takes no context action of its
own. With it off, rescue-tokens acts as before.

## The global install

`node _wxAI/engine/install-global.mjs` puts the engine in the developer's Claude profile, so it works in
every repo, with or without the kit. It writes the engine files, five hook entries in the profile's
`settings.json`, and the engine's agent files, and changes nothing else.

- `--check` only reports, and exits 1 when something is missing or out of date.
- `--uninstall` removes what it added, and nothing else. What the engine has saved stays.
- `--profile <dir>` names another profile folder.

A kit configure or upgrade does **not** run it, and does not update it: run it again after a kit update.
It writes to the developer's own profile, so run it only when they ask. With a project copy and a global
copy both present, each hook acts once. In a repo with no area map the engine runs without areas.

## Changing the engine

Rebuild the hash list after every edit. The marker's wording is in `marker.mjs` and nowhere else; a
change there needs the regression suite. That suite (`npm run test:engine-regression`) makes real model
calls, so it costs money; `-- --list` shows its cases for free. A row marked "information only" is
measured and kept, and never fails a run or a release; `--list` shows which rows those are, and each row's model.
