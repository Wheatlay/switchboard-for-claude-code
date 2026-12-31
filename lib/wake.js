'use strict';
// Sends a message into an idle conversation without the keyboard. A hook of Claude Code (`asyncRewake`) leaves
// a small background command waiting at Switchboard's address after every turn; when it ends with code 2,
// Claude Code wakes the conversation with what it printed. Nothing is typed and no window comes to the front.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const MARK = 'SWITCHBOARD_MCP_URL/wait'; // tells our hook from others

// A script's `claude -p` must not wait: it would hang until the hook ends. One started from a conversation
// inherits all of its variables, so the server also asks who started the process, see startedHere().
// Now and then Claude Code runs the hook in the foreground after all, and then takes no message until it ends. The
// first line it prints moves it to the background in that case too.
const COMMAND = '[ "$CLAUDE_CODE_ENTRYPOINT" = claude-vscode ] && [ -n "$SWITCHBOARD_MCP_URL" ] || exit 0; '
  + `echo '{"async":true,"asyncTimeout":${7 * 86400e3}}'; `
  + `m=$(curl -sf --noproxy '*' -H "x-claude-pid: $CLAUDE_PID" --data-binary @- "$${MARK}") && [ -n "$m" ] || exit 0; printf '%s' "$m" >&2; exit 2`;
const HOOK = { hooks: [{ type: 'command', command: COMMAND, asyncRewake: true, timeout: 7 * 86400 }] };
const EVENTS = ['SessionStart', 'Stop'];
const isOurs = (group) => (group?.hooks || []).some((h) => h?.type === 'command' && String(h.command).includes(MARK));

// The hook is a shell line: on Windows Claude Code runs it with Git Bash.
function canWait(onPath, env = process.env) {
  if (process.platform !== 'win32') return onPath('curl');
  return !!env.CLAUDE_CODE_GIT_BASH_PATH || onPath('git') || ['ProgramFiles', 'LOCALAPPDATA'].some((k) => env[k] && fs.existsSync(`${env[k]}/${k === 'LOCALAPPDATA' ? 'Programs/' : ''}Git/bin/bash.exe`));
}

function parentOf(pid) {
  return new Promise((resolve) => {
    const [cmd, args] = process.platform === 'win32'
      ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').ParentProcessId`]]
      : ['ps', ['-o', 'ppid=', '-p', String(pid)]];
    execFile(cmd, args, { timeout: 10e3, windowsHide: true }, (err, out) => resolve(err ? 0 : Number(String(out).trim()) || 0));
  });
}
// The Claude Code processes this window runs: one for each conversation in use. null = could not be told.
function ownClaudes(parent = process.pid) {
  return new Promise((resolve) => {
    const win = process.platform === 'win32';
    const [cmd, args] = win
      ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process -Filter "ParentProcessId=${parent} AND Name='claude.exe'" | ForEach-Object { $_.ProcessId }; 'end'`]]
      : ['ps', ['-eo', 'pid=,ppid=,comm=']];
    execFile(cmd, args, { timeout: 10e3, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
      const lines = String(out || '').split('\n').map((l) => l.trim()).filter(Boolean);
      if (err || (win && lines.pop() !== 'end')) return resolve(null);
      resolve(win ? lines : lines.map((l) => l.split(/\s+/)).filter(([, ppid, ...c]) => Number(ppid) === parent && /(^|\/)claude$/.test(c.join(' '))).map(([pid]) => pid));
    });
  });
}

const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };

// The conversations open right now, from the file each Claude Code process keeps in its account's folder
// (sessions/<pid>.json). Closing a tab ends its process. Scripts (`claude -p`, our own compact) do not count.
// null = could not be told: a version that writes no such files.
function liveSessions(dirs) {
  const open = new Set();
  let known = false;
  for (const dir of dirs) {
    let files;
    try { files = fs.readdirSync(path.join(dir, 'sessions')); } catch { continue; }
    known = true;
    for (const f of files) {
      if (!/^\d+\.json$/.test(f) || !alive(parseInt(f, 10))) continue; // a killed process leaves its file behind
      try {
        const o = JSON.parse(fs.readFileSync(path.join(dir, 'sessions', f), 'utf8'));
        if (!o.sessionId) return null;
        if (o.entrypoint !== 'sdk-cli') open.add(o.sessionId);
      } catch { return null; } // being written
    }
  }
  return known ? open : null;
}

// Whether this VS Code window started the Claude Code process: true for its conversations, false for
// scripts. Asked once per process.
const started = new Map();
function startedHere(pid) {
  if (!/^\d+$/.test(String(pid))) return Promise.resolve(false);
  if (!started.has(pid)) {
    if (started.size > 200) started.clear();
    started.set(pid, parentOf(pid).then((p) => p === process.pid));
  }
  return started.get(pid);
}

class Waiters {
  constructor() { this.open = new Map(); this.pids = new Map(); } // conversation -> response held back, its process

  add(session, res, pid) {
    if (!session) return res.end();
    this.release(session); // one per conversation: the one of the turn before is no longer needed
    this.open.set(session, res);
    this.pids.set(session, pid);
    res.on('close', () => { if (this.open.get(session) === res) this.open.delete(session); });
  }

  // The command outlives a Claude Code that was ended with its tab, and would wait for days.
  releaseDead() { for (const s of [...this.open.keys()]) if (this.pids.get(s) && !alive(this.pids.get(s))) this.release(s); }

  has(session) { this.releaseDead(); return this.open.has(session); }

  // False when nobody waits. True says it was handed over, not that Claude Code took it.
  send(session, text) {
    const res = this.open.get(session);
    if (!res) return false;
    this.open.delete(session);
    res.end(text);
    return true;
  }

  release(session) { this.send(session, ''); }
  releaseAll() { for (const s of [...this.open.keys()]) this.release(s); }
}

module.exports = { Waiters, startedHere, ownClaudes, liveSessions, alive, HOOK, EVENTS, isOurs, canWait, COMMAND };
