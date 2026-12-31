# Changelog

## 3.0.1

- Fix: a conversation whose tab you had closed was still compacted before a switch, if it was the last one used in the window. Closed conversations are now left alone, also when keeping the cache warm and when Claude planned to compact its own.
- Fix: other things that still counted on a closed conversation. A tab closed in the middle of a turn made the next switch reload the whole window, and a planned switch wait up to 10 minutes, also for its subagents. A switch, compact or "continue" that was still waiting opened the closed conversation again to go on in it. Text typed in a new conversation was put into the closed one before it after a switch. Hooks of closed conversations kept waiting in the background for days, and one of them could swallow a message.
- Closing the tab of a conversation that waits for a limit reset now cancels its continuation. Before, it was opened again and continued hours later. Restarting VS Code does not cancel it.

## 3.0.0

- When Claude compacts its own conversation, this now runs in the background right after its turn and the conversation is reopened with the short version. Before, `/compact` had to be typed, and was dropped without a word if you were at the keyboard for 15 minutes. If you write meanwhile, it runs after that turn; while the conversation still runs agents or background commands, it waits for them.
- Switching accounts no longer reloads the window when history is shared: the open conversations are closed and reopened on the new account, everything else in the window stays as it is. The window still reloads when Claude is in the middle of a turn, a conversation is open in the side bar, or more than 8 are open.
- Going on by itself and keeping the cache warm no longer need the keyboard: messages are sent to Claude Code in the background through its own `asyncRewake` hook. No window comes to the front, the screen stays off, and there is no waiting until you are idle. Typing is left only for when that fails, and for a planned `/compact` while agents or background commands still run.
- Optional, for those who also use Codex: `claudeAccounts.showGpt` (off by default) shows the 5-hour and weekly limits and the tokens of its GPT account next to the Claude ones, also in `accounts_status` and the status of the subagents. A click opens Codex. The limits come from Codex's own app server; no token is touched.

## 2.7.1

- Fix: token totals no longer start over or shrink. Accounts with shared history each kept a history of their own, so a new account knew only the last days; they now share one, and the separate ones (also of deleted accounts) are merged into it. A day counted again after its logs were deleted keeps the larger number, and days missed while VS Code was closed are caught up.
- Fix: a skill, agent or command made on a shared account before `~/.claude` had such a folder was visible on that account only. It now moves to `~/.claude`. **Repair links** adds what an account made in its own folder to the shared one instead of leaving it in a `.bak` folder.
- Fix: sharing history a second time could overwrite the `.conflict-<account>` copies of the first; Claude's memory index (`MEMORY.md`) is now merged line by line, so memories of every account are found; repairing a rewritten `history.jsonl` keeps the lines of both sides.
- Settings files of Claude Code are replaced in one step, so it never reads a half-written one.
- New **Full auto** switch in the account menu: sets everything Claude needs to watch limits, change accounts and go on by itself, or turns it off.
- Simpler menus: a gear next to each account opens everything about it; token usage is in the first menu; default account, clearing it and rules are one entry; limits refresh by themselves and no longer take a menu line. Shorter account tooltip and token list. Commands are listed under **Switchboard**.
- The notice before a limit is not shown while `claudeTools` is `auto`: Claude is told and switches by itself.
- Fix: switching accounts no longer compacts a conversation you left so long that its prompt cache expired (an hour, or 5 minutes, as Claude Code uses it). That read all of it at full price even if you only wanted to start something new. It is still compacted when the switch itself continues it: after a usage limit cut it off, or with a note from Claude.
- Claude is warned by the time left instead of the percentage: when a limit runs out in about 30 and 10 minutes at the current pace. The pace follows the last 10 minutes when they are faster than the last hour, so many agents started at once count right away, and it covers the weekly limit too. 85% and 95% stay as a fallback. Before, a fuller weekly limit could also hide a 5-hour limit about to run out.
- Claude sees what its subagents do: `accounts_status` lists those of the last hour (state, time, steps, tokens, context size, share of the use, last sign of life), and while two or more work, a short status with the burn rate comes with a tool call every 5 minutes. It warns about agents that are silent, keep failing, have a very large context or have not committed for 20 minutes in their git worktree, about a file that two of them edit at once, and about a computer short of memory. It is read from the local logs; no agent is asked.
- A reset less than 20 minutes away is waited for instead of switching: Claude is told to stay, and at a used-up limit `autoSwitchOnLimit` lets the conversation continue on the same account (needs `experimental.autoContinue`; a button switches anyway).
- A switch planned by Claude waits for running subagents, which the reload would end, unless the limit is about to run out. The status bar shows how many it waits for.
- The status bar says which limit a number belongs to (`5h`, `7d`) and shows the reset of the weekly limit too.
- Settings are easier to find your way in: 8 groups instead of 10, shorter descriptions, and values you rarely change (idle times, token thresholds, port, folders) moved to **Advanced** at the end. A setting that depends on another one says so first. Names, defaults and behavior stay the same; the details moved to the README.

## 2.7.0

- New tool for Claude, `compact_conversation` (with `claudeAccounts.claudeTools` on): Claude compacts its own conversation at a natural break, says what the summary must keep, and goes on with its own note. No account switch and no reload. It waits until Claude ends its turn and, when typed by Switchboard, until you are idle; the status bar shows it and a click cancels it. Refused for conversations under 40k tokens and within 10 minutes of the last time. `accounts_status` now also shows the size of the conversation.
- The README describes the features of 2.6.0: continuing a conversation on another account, tools for Claude, notices before a limit.
- Settings are regrouped: everything about moving a conversation is under **Shared history and files**, all limit notices under **Usage limits**, and everything that types by itself under **Continue by itself**. Names and values stay the same.

## 2.6.0

- Conversations go on after a switch again. Claude Code now refuses to continue a conversation on another account than it started on ("Nothing was sent: this session can't continue on your current sign-in"), which also stopped the automatic "continue". With shared history, Switchboard now turns that check off with Claude Code's own `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG`. The earlier messages are sent with the new account; to keep the check, turn off `claudeAccounts.continueAcrossAccounts`.
- New `claudeAccounts.claudeTools` (off by default): Claude can see the limits of all your accounts (`accounts_status`) and move the window to another one (`switch_account`), with your confirmation (`ask`) or by itself (`auto`). The switch waits until Claude ends its turn, and Claude goes on with its own note. `claudeToolsAccounts` limits which accounts it may use. With no account left, `continue_after_reset` lets Claude go on when the first limit resets. While working, Claude is told once at 85% and once at 95% of the limit.
- A question from Claude, a planned switch or a continuation shows in the status bar; a click answers or cancels it.
- After turning the tools on, reload every open VS Code window: conversations opened before note a harmless hook error ("MCP server 'switchboard' not connected") until then.
- The tooltip of an account says when its 5-hour limit runs out at the current pace, and by when to log in again. A login about to end is marked in the status bar and announced once a day, also for accounts not in use. **Manage accounts** has **Log in again**.
- Fix: permission rules for plans and memory no longer include `Write(...)`, which Claude Code ignores and warns about at every `claude -p`. Those, and the rules of deleted accounts, are removed from `settings.json`.
- Long conversations (100k tokens or more) are compacted before a switch, so the new account does not have to read all of it again. The account being left does it, or the new one when the old one is used up. Cancel on the notification switches without compacting. Settings: `compactBeforeSwitch`, `compactBeforeSwitchMinContext`.
- New notice before the limit is used up (`warnAtPercent`, default 90%), when another account has clearly more left.
- Clearer notifications: which limit is used up, when it resets and how long that is, how much each offered account has used. Used-up accounts are no longer offered. Errors have a **Show logs** button. After a switch the status bar shows the new account's limits.
- "continue" counts as sent only once it shows up in the conversation; if it does not, a notification says so.
- No second "continue" after a limit reset when Claude Code already went on by itself.
- Fix: subagents and limit errors no longer distort the conversation size and "Claude is done" state used by keep-alive.

## 2.5.24

- The artifact preview now runs design pages (.dc.html) instead of showing a simplified copy: values from the page logic, loops, conditions, imported components, clicks and state work as on claude.ai. A note appears only if something fails. An artifact whose entry file is not index.html opens at its own path, so its styles and imports load.

## 2.5.23

- An account whose folder was deleted outside Switchboard is removed from the list at start, instead of staying as a broken entry that auto-switch could still pick. Nothing happens when the parent folder is missing too (unplugged drive, unmounted share).

## 2.5.22

- Claude Code no longer asks "Trust this folder?" again after switching accounts. Trust is saved per account, so a folder trusted in one account was untrusted in the others. On every start Switchboard now copies trusted folders to all accounts (it only adds trust, never removes it), saving them with an uppercase drive letter, because Claude Code does not recognize a folder saved as c:/ instead of C:/.

## 2.5.21

- Plan mode no longer asks for permission (and can fail with "parent-directory symlink resolution changed") on accounts with shared history. Their plans folder was a link to ~/.claude/plans, and Claude Code does not trust writes through a link whatever the permission rules say. The folder is no longer shared: an existing link becomes a regular folder with a copy of the plans.
- Permission rules are set up at window start before any notification, so a notification left open no longer holds them back.

## 2.5.20

- Accounts kept outside ~/.claude no longer ask for permission every time Claude Code saves a plan (plan mode) or a memory. Switchboard allows those writes in each account's settings.json.
- When every account has hit its usage limit, a single notice says which one is free again first and when, instead of offering a switch to another used-up account.

## 2.5.19

- Keep-alive no longer pings every 2 minutes. A ping that reached the conversation before typing finished was taken as lost and sent again, without ever reaching the ping limit.

## 2.5.18

- After a switch for a usage limit, "continue" is only sent when the limit actually cut off a prompt you sent. A limit hit while a window starts up switches accounts without typing anything.
- "continue" and carried-over text go only to the window they came from. Before, another open window could take them and type "continue" into a new, unrelated conversation.
- After a switch, "continue" waits at most 15 minutes for keyboard and mouse to be idle, then gives up (after a limit reset it still waits up to a few hours).
- A repository's default account is no longer applied at startup while its usage limit is used up.

## 2.5.17

- The "hit its usage limit" notice no longer appears when Anthropic's servers are temporarily limiting requests ("not your usage limit"). Only a real account limit counts.

## 2.5.16

- The Continue button on the "continue will be sent once idle" notification (after a switch or a limit reset) now sends "continue" right away, even while you are using keyboard and mouse. Before, it only filled the input box, and a click during an idle check was ignored.

## 2.5.15

- Switching profiles carries over only the text typed (not yet sent) in Claude Code's input box of the window (Windows). The last sent prompt is no longer copied; with an empty input nothing is carried over.

## 2.5.14

- Fewer notifications: after a switch the "last prompt" note and simple confirmations (sent "continue", repository default set or removed) show briefly in the status bar instead of as pop-ups.

## 2.5.13

- Shared-profile accounts get the MCP servers from your default profile (`~/.claude.json`). They are copied when an account is added, relinked or switched to a shared profile, and again at startup. Only missing servers are added; an account's own servers are never changed or removed.

## 2.5.12

- `experimental.preventSleep`: the helper that holds off sleep ends by itself if VS Code crashes or is killed, so the computer can sleep again.

## 2.5.11

- Fix: auto-continue and keep-alive pings no longer give up when the VS Code window has to be brought to the front. The Alt press used for that counted as your input and failed the last idle check.
- The log says when auto-continue starts waiting for you to be idle.

## 2.5.10

- Idle times are now set in seconds: `experimental.autoContinueIdleSeconds` (default 60) and `experimental.keepCacheWarmIdleSeconds` (default 60). Values set in the old ...IdleMinutes settings are still used until you set the new ones.
- The auto-continue notifications show the idle time you set instead of a fixed 3 minutes.
- Switching profiles carries your last prompt over even when Switchboard had not seen it while typing (e.g. a new profile whose projects folder appeared or was linked after VS Code started): it is read from the newest session file of the folder.
- Keep-alive pings and auto-continue work behind a screen saver (one without a password): it is ended for a few seconds without counting as input, the message is typed, and the screen saver starts again. A locked screen is skipped and logged.
- Keep-alive checks that the ping arrived in the conversation and tries again a minute later if it did not. Pings start 5 minutes before a 1-hour cache expires, which leaves room for retries.
- New `experimental.afterTyping`: after typing behind a screen saver, bring the screen saver back (default) or turn the screen off.
- New `experimental.preventSleep` (off): keeps the computer from sleeping while a ping or auto-continue is waiting.
- New command **Test auto-continue behind the screen saver (experimental)**.

## 2.5.9

- No more repeated "not linked to these shared items: settings.json" warning. When Claude Code saves settings.json over the link, the next start relinks it silently: identical content is just relinked, a newer edit made in the account becomes the shared version (the previous one is backed up as settings.json.bak-<time>). The warning remains only when ~/.claude has the newer version.
- Auto-continue brings the right VS Code window to the front more reliably (any title format) and logs why when it cannot.
- Keep-alive pings are no longer scheduled for conversations whose cache already expired before VS Code started.

## 2.5.8

- Experimental `claudeAccounts.experimental.keepCacheWarm` (off, Windows only, at your own risk): while you are away, keeps the prompt cache of a large conversation warm with a short `[keep-alive]` ping shortly before the cache expires. At most `keepCacheWarmPings` pings (default 2) after your last prompt; only for contexts of at least `keepCacheWarmMinContext` tokens (default 100k), after `keepCacheWarmIdleMinutes` (default 2) without input, and not while Claude is working or a limit is reached.
- Auto-continue and keep-alive pings no longer touch what you have typed in Claude Code: the draft is moved aside, the message is sent, and the draft is put back. Your clipboard is restored.
- New `claudeAccounts.experimental.autoContinueIdleMinutes` (default 3): idle time before auto-continue types `continue`.

## 2.5.7

- The wait for a limit reset is also checked every minute, so a long wait (a weekly reset days away) is not thrown off when the computer sleeps.

## 2.5.6

- After any account switch, your last sent prompt is typed back into Claude Code (the same conversation with shared history, a new one otherwise) and copied to the clipboard. Pasted images are not carried over.
- New `claudeAccounts.remindOnLimitReset` (on by default): when the limit resets, a notification offers to continue the interrupted conversation with `continue` typed in.
- Experimental `claudeAccounts.experimental.autoContinue` (off, Windows only, at your own risk): after the reset, once keyboard and mouse have been idle for 3 minutes, brings the VS Code window to the front and types `continue` + Enter. Retries every minute for up to 6 hours; several windows take turns. With auto-switch and shared history, the account switched to continues right away. Command **Test auto-continue (experimental)** tries the keystrokes.
- With auto-switch on and every account used up, the extension waits for whichever account resets first and switches to it.
- The **More** menu is grouped (Accounts, This repository, Usage, Tools); shared history is shown as an on/off toggle, and "..." marks items that open another list.
- **Token usage** opens at once and fills in, without a progress notification; with shared history it is named **Token usage (local logs)**.
- Brazilian Portuguese translation removed; the UI is English only.
- Settings are regrouped into Switching accounts, Default account per repository, Shared files and history, Usage limits, After a limit resets, Status bar and account picker, Artifact preview and Advanced; outdated descriptions are fixed.

## 2.5.5

- Log in and log out work without `claude` on PATH: when it is missing, the CLI bundled with the Claude Code extension is used. If neither is found, a clear error replaces a failing terminal.
- Creating an account with an isolated profile now says that CLAUDE.md, agents, skills and settings from `~/.claude` do not apply to it, and offers to switch it to a shared profile.

## 2.5.4

- Artifact preview also picks up pages published with the artifacts connector (`publish_files`), not only the built-in Artifact tool. The page is served from the folder of its published files.

## 2.5.3

- Logging in or out of an account other than the selected one now acts on that account. Before, with `claudeAccounts.applyToTerminal` on, the terminal got the selected account's folder.
- Logging in or out of the selected account reloads the window as set in `claudeAccounts.reloadBehavior`, so the Claude Code panel picks up the change.

## 2.5.2

- Settings are grouped into sections (Accounts, Shared files and history, Status bar and account picker, Usage limits, Artifact preview), and every reload choice has a description.
- Setting descriptions link to the settings they depend on.
- Turning `claudeAccounts.shareHistory` on or off in Settings now goes through the same dialog as the command, so existing history is merged or copied instead of being silently relinked.
- All settings now apply to every window (user settings only); per-workspace values are ignored.

## 2.5.1

- Items that appear in `~/.claude` after an account was set up (e.g. `agents`) are linked into the account automatically when it has nothing there, instead of a "not linked" warning.
- The "last prompt is in the clipboard" notice shows only when there was a prompt to copy.

## 2.5.0

- **Auto-switch on usage limit** (`claudeAccounts.autoSwitchOnLimit`, off by default). When the current account hits its limit, the window switches to the account with the most headroom and reloads. The prompt you sent last is copied to the clipboard, ready to paste again.
- The "hit its usage limit" notice no longer comes back after switching accounts with shared history on.

## 2.4.1

- No more repeated "not linked to these shared items" warning for items Claude Code has removed from `~/.claude` (e.g. `todos`).
- Plan limits refresh as soon as Claude Code renews an account's login (e.g. right after a switch), instead of showing the last known numbers for up to a minute or two.

## 2.4.0

- **Local artifact preview.** Artifacts that Claude Code publishes from local files open on `http://127.0.0.1:4999` from every account, with no claude.ai login and live reload. Design canvases show their boards with pan and zoom. Artifacts are found in the session logs, so nothing is added to your Claude Code settings. On by default (`claudeAccounts.artifactPreview`); each new artifact opens in the preview by itself (`claudeAccounts.artifactPreviewAutoOpen`).
- Plan limits are read from the same endpoint as Claude Code's `/usage`, so checking them no longer uses any tokens. New `claudeAccounts.planLimits` setting to turn them off.
- `scope`, `shareHistory` and `rules` can only be set in user settings, so a repository's `.vscode/settings.json` can no longer change them.
- Logs in **Output > Switchboard for Claude Code**, and a **Show logs** command.
- An account near its limit keeps its own color: the yellow (75%+) or red (90%+) background now sits on a separate item with the numbers, right next to the account name.
- After switching accounts the window now reloads by default (`claudeAccounts.reloadBehavior`: `always`).

## 2.3.0

- Token usage keeps a long-term history: daily totals per model are saved in a small file, so they survive Claude Code deleting old logs.
- The usage view shows today, 7 days, 30 days and all time, each with an estimate of what it would cost at API prices.
- The usage view is also available when history is shared between accounts.

## 2.2.3

- The 7-day limit now shows in the status bar whenever it is at 50% or more, also next to a high 5-hour number.

## 2.2.2

- New icon: a plan-limit gauge in account colors.

## 2.2.1

- First release of Switchboard for Claude Code, a fork based on Multi-Account Switcher for Claude Code 1.1.0 by Kahuê Costa.
- Plan limits (5-hour and 7-day) per account in the status bar, tooltip and picker, with a **Refresh plan limits** command.

## 1.1.0

- Account identity: e-mail, plan and organization in the status bar, tooltip and picker. Only non-secret fields are read.
- Per-account color (theme-aware palette), icon or emoji, and status-bar style (`name`, `initials`, `icon`).
- Optional image per account in the picker, chosen from a file, or opt-in Gravatar.
- Inline buttons in the account picker: rename, appearance, log in, remove.
- Default-account rules by folder or git-remote pattern (`claudeAccounts.rules`), plus an **Add default-account rule** command.
- Usage-limit assistant: offers switching accounts when the current one hits its limit.
- **Show usage by account**: tokens today and over the last 7 days, from local logs.
- Per-account environment variables, kept locally.
- **Switch to previous account** command (`Ctrl+Alt+Shift+A` / `Cmd+Alt+Shift+A`).
- Settings Sync for account names, colors, icons and repository defaults.
- Data from 1.0 is migrated automatically.

## 1.0.0

First public release.

- Per-window and per-repository account switching through `CLAUDE_CONFIG_DIR`, with no changes to `~/.claude`, the repository or VS Code settings.
- Shared and isolated profiles, convertible in either direction.
- Optional shared conversation history, merging the existing history of every account.
- Integrated-terminal support.
- Detection of an overriding `CLAUDE_CONFIG_DIR` in `claudeCode.environmentVariables`.
- Detection and repair of broken shared links.
- Import of account folders created by earlier installs.
- English and Brazilian Portuguese UI.
