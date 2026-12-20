# explain-everything

A Claude Code mod that explains the commands and code Claude writes, right in the chat.
Hover a word in a code block and a small card explains it, like a tiny built-in man page.

- **Local first.** Commands and flags are explained from your own computer's `man` pages,
  bash `help` (for builtins like `cd`), and a built-in dictionary of shell syntax
  (`|`, `&&`, `2>&1`, `$?`, `~`, quotes, `if`/`fi` …).
- **[ More ] for an AI explanation.** Every code block gets a `More` button that asks a small,
  fast Claude model (Haiku) to explain the whole block and each part. Works for any language,
  not just shell.
- **Saved for next time.** General explanations (a command, a flag, a keyword) are stored and
  reused in every future block and session, so the same thing is never explained twice.
  Code is passed through Claude Code's credential redaction before it is sent.
- **Bash calls too.** Commands Claude runs get a hoverable `ⓘ` line under them.
  `/explain tools` turns it off or on; `/explain` shows how much is saved.

Hovering needs Claude Code in a terminal that reports the mouse.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install explain-everything --marketplace andrelindhe-create/explain-everything
```

Answer `y` to add the marketplace, then choose a scope (user scope = every session).

From a shell:

```
claude plugin install explain-everything --marketplace andrelindhe-create/explain-everything
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then
Plugins, Add marketplace with `andrelindhe-create/explain-everything`, then Add plugin.

## Make it yours

`hooks/style.ts` holds the instructions sent with every `More` press: language, length,
level, whether to warn about risky commands. Edit it to change how explanations are written.

## License

MIT
