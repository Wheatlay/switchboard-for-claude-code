'use strict';
// Compacts a conversation in the background: runs /compact on it with Claude Code's own CLI.
// Claude Code reads the shorter version when the window reloads.
const { spawn } = require('child_process');

// The compact_boundary line of the CLI's stream-json output, as { pre, post } tokens; null without one.
function parseBoundary(output) {
  for (const line of String(output).split('\n')) {
    if (!line.includes('compact_boundary')) continue;
    try {
      const o = JSON.parse(line);
      if (o.subtype !== 'compact_boundary') continue;
      const m = o.compact_metadata || o.compactMetadata || {};
      return { pre: m.pre_tokens ?? m.preTokens ?? 0, post: m.post_tokens ?? m.postTokens ?? 0 };
    } catch { /* not a complete JSON line */ }
  }
  return null;
}

// The error text of a run without a boundary, for the log.
function failureText(output) {
  for (const line of String(output).split('\n').reverse()) {
    try {
      const o = JSON.parse(line);
      if (o.type === 'result') return String(o.result || (o.errors || []).join('; ') || o.subtype || 'no result').slice(0, 300);
    } catch { /* not JSON */ }
  }
  return String(output).trim().slice(-300) || 'no output';
}

// The environment for the CLI: this process's one without what belongs to a running Claude Code session.
function compactEnv(base, configDir) {
  const env = {};
  for (const [k, v] of Object.entries(base)) if (!/^(CLAUDECODE|CLAUDE_CODE_|CLAUDE_CONFIG_DIR$|CLAUDE_AGENT_)/i.test(k)) env[k] = v;
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
  env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG = '1'; // the target account may compact a conversation another one started
  return env;
}

// Resolves to { pre, post }, { cancelled: true } or { error }. Never rejects.
// onCancel(fn): registers the function that stops the run.
// keep: what the summary has to hold on to.
function compactSession({ bin, configDir, sessionId, cwd, keep = '', env = process.env, timeoutMs = 180e3, onCancel = () => {} }) {
  return new Promise((resolve) => {
    let out = '', cancelled = false, timedOut = false;
    let proc;
    try {
      // --safe-mode: no hooks, MCP servers or plugins, which a summary does not need.
      proc = spawn(bin, ['-p', '--resume', sessionId, '--safe-mode', '--output-format', 'stream-json', '--verbose', `/compact ${keep}`.trim()],
        { cwd, env: compactEnv(env, configDir), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { return resolve({ error: e.message }); }
    const timer = setTimeout(() => { timedOut = true; proc.kill(); }, timeoutMs);
    onCancel(() => { cancelled = true; proc.kill(); });
    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.on('data', (d) => { out += d; });
    proc.on('error', (e) => { clearTimeout(timer); resolve({ error: e.message }); });
    proc.on('close', () => {
      clearTimeout(timer);
      const b = parseBoundary(out);
      resolve(b || (cancelled ? { cancelled: true } : { error: timedOut ? 'timed out' : failureText(out) }));
    });
  });
}

// Whether the prompt cache of a conversation, last used at `lastAt`, is gone.
const cacheExpired = ({ lastAt, ttlMs }, now = Date.now()) => now > lastAt + ttlMs;

module.exports = { compactSession, cacheExpired, parseBoundary, failureText, compactEnv };
