# dash

A two-line "car dashboard" band above the prompt in Claude Code (desktop Code tab and terminal).

Line 1 shows one view at a time:

- **LIVE**: the model working now, this turn's tokens (in / out / cache read / cache write), and running subagents.
- **CHAT**: per-model totals for this session, main loop plus every subagent.
- **ALL**: per-model totals across every transcript on this machine.

Line 2 holds the gauges: context fill with a bar (amber past 70%, red past 90%), a cost estimate (`≈`, client-side, not your bill), session duration, and the last skill triggered.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install dash --marketplace peccosan/claude-dash
```

Answer `y` to add the marketplace, then pick a scope (user scope makes it load in every session).

From a shell:

```
claude plugin install dash --marketplace peccosan/claude-dash
```

In the Claude desktop app, where `/plugin` does not run: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `peccosan/claude-dash`, then **Add plugin**.

A mod installed from a terminal at the user scope also loads in the desktop app's Code tab.

Needs a Claude Code version with hooks-module mods (2.1.335 or later was used to build and test it).

## Commands

- `/dash` cycles LIVE > CHAT > ALL.
- `/dash live`, `/dash chat` and `/dash all` jump straight to a view. The choice persists across sessions.
- `/dash status` shows timings, n/a reasons, recent errors and a plain-text copy of every view.
- `/dash refresh` rescans now.

## Where the numbers come from

- Context, cost and duration come from the engine (`$.session.usage()`).
- LIVE turn tokens come from each model response as it completes (`turn.step`).
- Running subagents come from `$.agent.list()`.
- CHAT and ALL come from the `usage` records in `~/.claude/projects/**/*.jsonl` and `<session>/subagents/*.jsonl`. Each `message.id` is counted once, because a response is written once per content block.

All-time totals are cached in the mod's store. Each refresh reads only the bytes appended since the last scan. The current session is checked every 3 s and everything else every 30 s. Totals are kept after Claude Code deletes old transcripts, which it does after 30 days by default. A failed refresh shows `dash:err`, and the details are logged in `/dash status`.

## Turning it off

Collapse the band with `[-]` or ctrl+x ctrl+a. To remove it, run `/plugin uninstall dash` (or `claude plugin uninstall dash` from a shell).

## License

MIT
