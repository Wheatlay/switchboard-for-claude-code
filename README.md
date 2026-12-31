<div align="center">

<img src="images/icon.png" width="96" alt="Switchboard icon">

# Switchboard for Claude Code

**Several Claude Code accounts. One editor. Always know how much you have left.**

Switch accounts per window or per repository, and see each account's 5-hour and 7-day plan limits right in the status bar.

</div>

---

## Why Switchboard

|  |  |
| --- | --- |
| **One account per window** | Work and personal side by side, in two windows, at the same time. |
| **Remembers each repo** | Open a repository and its account is applied for you. |
| **Plan limits at a glance** | 5-hour and 7-day usage for every account, before you hit the wall. |
| **The conversation goes with you** | Switch accounts mid-conversation: it is compacted, moved and continued on the other account. |
| **Claude can do it itself** | Optional tools let Claude check every account's limits, ask to switch before it runs out, and compact its own conversation. |
| **Your `~/.claude` stays in place** | It becomes the *Default* account and is never moved or deleted. The few entries added to it are [listed below](#privacy). |

## Get started in a minute

1. Click **Claude: default** in the status bar → **Add account…**
2. Name it and choose a profile:
   - **Shared**: reuses your settings, `CLAUDE.md`, agents, skills and plugins and keeps its own login.
   - **Isolated**: everything separate.
3. Choose **Log in**. A terminal opens and runs `claude auth login` for that account (with the CLI bundled in the Claude Code extension when `claude` is not on PATH).
4. Switch any time from the status bar. With shared history, your conversations reopen on the new account within seconds; otherwise the window reloads.

> Run `/status` in the Claude Code panel to confirm which account is active.

## Features

**Accounts**
- Per-window accounts that run at the same time
- Default account per repository, keyed by its git remote, so every clone shares it
- Rules: every repo under `~/work/**`, or from `github.com/my-company/*`, uses a given account
- Quick toggle between the last two accounts: `Ctrl+Alt+Shift+A` (`Cmd+Alt+Shift+A` on macOS)
- The integrated terminal's `claude` CLI uses the same account as the panel

**Usage**
- 5-hour and 7-day plan limits per account, in the status bar, tooltip and picker
- Tokens used today, over 7 and 30 days and all time, with what it would cost at API prices. Daily totals are kept, so the history outlasts Claude Code's log cleanup. Accounts with shared history have one total.
- Notice at 90% of a limit, and again when it is used up, with a one-click switch to the account with the most left
- The account tooltip says when a limit runs out at your current pace
- Reminder before an account's login ends, also for accounts you are not using

**Same conversation, another account** (with [shared history](#settings) on)
- A conversation started on one account goes on after a switch, where Claude Code by itself would refuse it
- Conversations of 100k tokens or more are compacted first, so the new account does not have to read all of it again. One you left so long that its prompt cache expired is not: that would cost a full read of a conversation you may be done with
- When a limit resets, Switchboard offers to continue the interrupted conversation. On Windows it can do that by itself (experimental). Closing its tab cancels that

**Full auto** (off by default)
- One switch in the account menu: Claude watches the limits, changes accounts and goes on where it stopped. It turns on shared history, the tools below (`auto`), `autoSwitchOnLimit` and, on Windows, `experimental.autoContinue`, after telling you what that means.

**Tools for Claude** (off by default, `claudeAccounts.claudeTools`)
- `accounts_status`: Claude sees the limits, reset times and pace of all your accounts
- `switch_account`: Claude asks you to switch (`ask`) or does it by itself (`auto`) once it ends its turn, then goes on with its own note
- `continue_after_reset`: with no account left, Claude goes on when the first limit resets
- `compact_conversation`: Claude shortens its own long conversation at a natural break, keeps what it names, and goes on. This runs in the background as soon as its turn ends, also while you work; if you write first, it waits for the end of that turn
- While working, Claude is told when a limit, 5-hour or weekly, runs out in about 30 and 10 minutes at the current pace (at 85% and 95% while the pace is not known yet), and when it resets. With the reset less than 20 minutes away it stays on the account and goes on after it
- While Claude leads several subagents, it gets a short status every 5 minutes: who works on what, for how long and with what share of the use, how fast the limit goes, and only when it happens: who is silent, keeps failing, has grown too large or has not committed for 20 minutes (in its own git worktree), which file two agents edit at once, and when the computer runs short of memory. Read from the local logs, so it costs only those few lines
- A planned switch waits for running subagents, since the reload would end them, unless the limit is about to run out
- What is planned shows in the status bar; a click cancels it
- After turning the tools on, reload every open VS Code window

**Artifacts from any account**
- A claude.ai artifact opens only in a browser logged into the account that published it. Switchboard previews artifacts that Claude Code publishes from local files on `http://127.0.0.1:4999`, from every account, with no login and live reload. Design canvases show their boards: pan, zoom, fit.
- Each new artifact opens in the local preview by itself (or, with `artifactPreviewAutoOpen` off, a notification offers it). All of them are listed in **More > Artifacts**.

**Personal touch**
- E-mail, plan (e.g. Pro, Max 20x) and organization for each account
- Own color, icon or emoji, and optional picture per account
- Per-account environment variables, such as a default model or proxy, kept locally
- Settings Sync carries names, colors and repo defaults to your other machines. Logins stay local.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `claudeAccounts.scope` | `workspace` | `workspace`: each window or repo remembers its account. `user`: one account everywhere. |
| `claudeAccounts.accountsRoot` | `~/.claude-accounts` | Where account folders live. |
| `claudeAccounts.sharedItems` | settings, CLAUDE.md, agents… | What shared-profile accounts reuse from `~/.claude`. |
| `claudeAccounts.shareHistory` | `false` | Shared conversation history and project memory. Change it with the **Share history** command so existing history is merged. |
| `claudeAccounts.continueAcrossAccounts` | `true` | With shared history, a conversation goes on after a switch instead of being refused by Claude Code. Its earlier messages are then sent with the new account. |
| `claudeAccounts.compactBeforeSwitch` | `true` | Compact a long conversation (from `compactBeforeSwitchMinContext`, 100k tokens) before switching. Skipped when it is closed or its prompt cache has expired, unless the switch itself continues the conversation. |
| `claudeAccounts.historyItems` | projects, history.jsonl… | What counts as history. |
| `claudeAccounts.autoApplyRepoDefault` | `true` | Apply the repository's account when it opens. |
| `claudeAccounts.reloadBehavior` | `always` | Reload after switching: `ask`, `always` or `never`. With shared history, `always` only reopens the conversations, without a reload, unless Claude is in the middle of a turn or a conversation is open in the side bar. |
| `claudeAccounts.planLimits` | `true` | Show the 5-hour and 7-day plan limits. |
| `claudeAccounts.applyToTerminal` | `true` | Use the account in integrated terminals too. |
| `claudeAccounts.loginCommand` | `claude auth login` | Command used to log in. |
| `claudeAccounts.statusBarStyle` | `name` | `name`, `initials` or `icon`. |
| `claudeAccounts.showPlan` | `true` | Show the plan name. |
| `claudeAccounts.rules` | `[]` | Default-account rules, see below. |
| `claudeAccounts.artifactPreview` | `true` | Local artifact preview. |
| `claudeAccounts.artifactPreviewAutoOpen` | `true` | Open each new artifact's preview automatically. |
| `claudeAccounts.artifactPreviewPort` | `4999` | Port of the preview. |
| `claudeAccounts.suggestSwitchOnLimit` | `true` | Offer a switch when you hit a limit. |
| `claudeAccounts.autoSwitchOnLimit` | `false` | Switch to the account with the most left without asking. |
| `claudeAccounts.warnAtPercent` | `90` | Offer a switch before the limit is used up. `0` turns it off. Not shown with `claudeTools` on `auto`. |
| `claudeAccounts.claudeTools` | `off` | Tools for Claude to see all limits and switch accounts: `off`, `ask` (you confirm each switch) or `auto`. |
| `claudeAccounts.claudeToolsAccounts` | `[]` | Accounts those tools may use. Empty: all. |
| `claudeAccounts.remindOnLimitReset` | `true` | When the limit resets, offer to continue the interrupted conversation. |
| `claudeAccounts.experimental.autoContinue` | `false` | Experimental, Windows: after the reset, type `continue` + Enter into Claude Code by itself once you've been idle for `experimental.autoContinueIdleSeconds` (default 60 s). Brings the VS Code window to the front. Also sends Claude's note after `switch_account`. |
| `claudeAccounts.experimental.preventSleep` | `false` | Experimental, Windows: keep the computer awake while something is waiting to be sent. |
| `claudeAccounts.experimental.keepCacheWarm` | `false` | Experimental, Windows: keep the prompt cache of a large conversation warm while you are away. More options in Settings. |
| `claudeAccounts.gravatar` | `false` | Gravatar pictures in the picker. |
| `claudeAccounts.showGpt` | `false` | For those who also use Codex: the limits and tokens of its GPT account next to the Claude ones, also for Claude's tools. No switching to it. |

<details>
<summary><b>Rules</b></summary>

Rules are checked in order for any repository without its own default:

```json
"claudeAccounts.rules": [
  { "pattern": "github.com/my-company/*", "account": "work" },
  { "pattern": "~/personal/**", "account": "Personal" }
]
```

A pattern that starts with `~`, `/` or a drive letter matches the folder path. Anything else matches the git remote. `*` matches one segment and `**` matches any depth. `account` is the account's id or its name.

</details>

<details>
<summary><b>Going on by itself (experimental, Windows)</b></summary>

`experimental.autoContinue` and `experimental.keepCacheWarm` send messages into a conversation for you. They add a hook to Claude Code's `settings.json` (`asyncRewake`, on `SessionStart` and `Stop`): after each turn a small background command waits for a message from Switchboard, and Claude Code wakes the conversation with it. Nothing is typed, you can go on working, and it also works behind a screen saver or lock screen. It needs Git Bash. Turning both settings off removes the hook.

When that is not possible, the old way is left: once keyboard and mouse have been idle for the set time (60 s by default), the VS Code window comes to the front and the message is typed. Keystrokes go to whatever is in front, so a window that pops up at that moment could receive them. A `/compact` that Claude planned is typed only while its conversation still runs agents or background commands, which a background compact would end.

- **Continue** sends `continue`, or Claude's own note when Claude planned the step with its tools. After a limit reset it retries every minute for up to 6 hours. Several waiting windows take turns.
- **Keep the cache warm** sends `[keep-alive] Reply only with OK and do nothing else.` shortly before the prompt cache of a large conversation (100k tokens by default) expires. Each ping reads the whole context and adds two messages. It stops after `keepCacheWarmPings` pings (2) until you send a prompt, and is skipped while Claude works or a limit is used up.

</details>

<details>
<summary><b>How it works</b></summary>

Claude Code reads its configuration folder from `CLAUDE_CONFIG_DIR`. Each account is a folder under `~/.claude-accounts/`. Switchboard sets that variable for the window, and for its terminals, before Claude Code starts. That is why it activates on startup.

Shared items are links. On Windows, folders use junctions, which need no admin rights.

A conversation belongs to the account it was started on, and Claude Code refuses to continue it on another one. With shared history, Switchboard turns that check off with Claude Code's own `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG`. Compacting before a switch runs `/compact` with the Claude Code extension's CLI in the background.

</details>

<details>
<summary><b>Known limitations</b></summary>

- Don't set `CLAUDE_CONFIG_DIR` in `claudeCode.environmentVariables`. It overrides switching everywhere. Switchboard detects this and offers to remove it.
- If `/status` shows the wrong account right after startup, reload the window once.
- MCP servers go from `~/.claude` to the shared accounts, not back: one added while on another account stays there. Add it to the default account to have it everywhere.
- Plans are kept per account: Claude Code does not save them through a link.
- If a tool replaces a shared file instead of editing it, the link breaks. Switchboard offers **Relink** and keeps a `.bak` copy.
- After a switch Claude keeps the messages but not its earlier thinking: Claude Code ties that to the organization it was written in.
- Continuing by itself works on Windows only. Elsewhere the text waits in the input box.
- On macOS, logins live in the Keychain, so the plan may not show.
- The artifact preview shows files as they are on disk. Design pages run on a small local stand-in for the claude.ai runtime (values, loops, conditions, imports, clicks, state), so rare features may differ; files uploaded to claude.ai are not shown, and artifacts in a session scratchpad disappear when Windows cleans its temp folder.
- Plan limits, usage and artifact detection rely on undocumented Claude Code formats and may break after updates.

</details>

## Privacy

- **No telemetry.** Nothing is collected about you.
- **Plan limits.** To read your limits, Switchboard takes the account's Claude Code login token from `.credentials.json` and asks `api.anthropic.com` for the account's usage, the same way Claude Code's `/usage` does. No tokens are used. Only if that fails does it fall back to a one-token request, whose response headers carry the limits. The login token goes only to Anthropic and is never stored or shown. Turn this off with `claudeAccounts.planLimits`.
- **GPT** (off by default). The limits are asked from the Codex program on your machine (`codex app-server`), which uses its own login; no tokens are used. Switchboard reads only the e-mail and plan from `auth.json` and token counts from Codex's session logs.
- **Artifact preview.** The preview server listens only on 127.0.0.1 and accepts only requests addressed to 127.0.0.1 or localhost. It serves just the folders of published artifacts, never hidden files such as `.env`.
- **Gravatar** (off by default) sends a SHA-256 hash of the account's e-mail to gravatar.com.
- **Tools for Claude** (off by default). A server on 127.0.0.1 with a random address per window tells Claude the names, plans and limits of your accounts, never e-mails or tokens. It is listed as `switchboard` in each account's `.claude.json`, with a hook in `settings.json` that tells Claude when the limit gets close; `off` removes both. Outside VS Code it offers nothing.
- **What it changes outside its own storage.** Account folders in `~/.claude-accounts`. In each account's `.claude.json`: trusted folders and, for shared profiles, MCP servers are copied between accounts. In `settings.json` of accounts outside `~/.claude`: `Edit(...)` permission rules for plans and memory (a shared profile's `settings.json` is the one in `~/.claude`). With tools for Claude on: the server and the hook above.

## Requirements

- VS Code 1.85+, or Cursor, VSCodium or Windsurf
- The official Claude Code extension

## Credits

Switchboard is a fork of **[Multi-Account Switcher for Claude Code](https://github.com/Kahuecosta/account-switcher-for-claude-code)** by Kahuê Costa, who built the account switching. The plan-limit display was inspired by **[Claude Status](https://github.com/long-910/vscode-claude-status)** by Small Long and **[Claude Code Usage Bar](https://github.com/smanettu/vscode-claude-usage)** by Vincenzo Vitale. Thank you all.

## License

[MIT](LICENSE.txt). The license file keeps the original copyright notices.

<sub>Switchboard is a community project and is not affiliated with or endorsed by Anthropic. "Claude" and "Claude Code" are trademarks of Anthropic, PBC.</sub>
