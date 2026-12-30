'use strict';
// The GPT account of Codex (CLI and VS Code extension) on this machine: who is logged in, its plan limits and
// its token usage. The limits come from Codex itself, through its app server: it uses its own login, so
// Switchboard never touches the token, and asking costs no tokens.
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');
const { listJsonl, dayKey, emptyTotals } = require('./usage');
const { LoggedOut } = require('./limits');

const codexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const authFile = (home = codexHome()) => path.join(home, 'auth.json');

// codex.exe of the OpenAI extension, else the one on PATH. null = not installed.
function findCodex(extensionPath, dirs = (process.env.PATH || '').split(path.delimiter)) {
  const exe = process.platform === 'win32' ? 'codex.exe' : 'codex';
  if (extensionPath) {
    const bin = path.join(extensionPath, 'bin');
    try {
      for (const d of fs.readdirSync(bin)) { const p = path.join(bin, d, exe); if (fs.existsSync(p)) return p; }
    } catch { /* another layout */ }
  }
  for (const d of dirs) if (d && fs.existsSync(path.join(d, exe))) return path.join(d, exe);
  return null;
}

// Only the e-mail and plan are taken out of the login file; tokens are never returned, stored or logged.
function readCodexIdentity(home = codexHome()) {
  let j;
  try { j = JSON.parse(fs.readFileSync(authFile(home), 'utf8')); } catch { return { loggedIn: false }; }
  let claims = {};
  try { claims = JSON.parse(Buffer.from(j.tokens.id_token.split('.')[1], 'base64url').toString('utf8')); } catch { /* API key login */ }
  const plan = claims['https://api.openai.com/auth']?.chatgpt_plan_type;
  return {
    loggedIn: !!(j.tokens?.access_token || j.OPENAI_API_KEY), email: claims.email || null, organization: null, loginEnds: null,
    plan: plan ? plan[0].toUpperCase() + plan.slice(1) : j.OPENAI_API_KEY ? 'API key' : null,
  };
}

// { u5, r5, u7, r7, at } like the limits of a Claude account. Windows are told apart by their length.
function toLimits(r, now = Date.now()) {
  const out = { u5: 0, u7: 0, r5: null, r7: null, at: now };
  for (const w of [r?.primary, r?.secondary]) {
    if (!w) continue;
    const k = (w.windowDurationMins ?? 300) <= 1440 ? '5' : '7';
    out['u' + k] = Math.round(w.usedPercent || 0);
    out['r' + k] = w.resetsAt ? w.resetsAt * 1000 : null;
  }
  return out;
}

function fetchCodexLimits(bin, { args = ['app-server'], timeoutMs = 15e3, home = codexHome() } = {}) {
  if (!fs.existsSync(authFile(home))) return Promise.reject(new LoggedOut('not logged in'));
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, { cwd: os.homedir(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, CODEX_HOME: home } });
    let buf = '', over = false;
    const end = (fn, v) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      proc.stdin.end(); // it quits by itself; the kill is for one that does not
      setTimeout(() => proc.kill(), 3000).unref();
      fn(v);
    };
    const timer = setTimeout(() => end(reject, new Error('Codex did not answer')), timeoutMs);
    const send = (o) => proc.stdin.write(JSON.stringify(o) + '\n');
    proc.on('error', (e) => end(reject, e));
    proc.stdin.on('error', () => {});
    proc.on('exit', () => end(reject, new Error('Codex closed without an answer')));
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0;) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (o.id === 1 && !o.error) { send({ method: 'initialized' }); send({ id: 2, method: 'account/rateLimits/read' }); }
        else if (o.id === 1 || (o.id === 2 && o.error)) end(reject, new Error(String(o.error.message || 'Codex error').slice(0, 200)));
        else if (o.id === 2) {
          const r = o.result?.rateLimitsByLimitId?.codex || o.result?.rateLimits;
          if (r?.primary || r?.secondary) end(resolve, toLimits(r)); else end(reject, new Error('Codex reports no plan limits'));
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'switchboard', title: 'Switchboard', version: '1' } } });
  });
}

// Daily totals like summarizeUsage() gives for Claude, from Codex's session logs.
async function summarizeCodex(dir, now = Date.now(), since = 0) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const result = { today: emptyTotals(), week: emptyTotals(), days: {} };
  const seen = new Set();
  for (const file of await listJsonl(dir, since)) {
    const stream = fs.createReadStream(file, { encoding: 'utf8', highWaterMark: 1 << 20 });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let model = 'gpt';
    // Newer versions log each answer with its id; older ones only a running count, which is repeated when just
    // the limits changed and copied along when a conversation is forked.
    const answers = [], counts = [];
    try {
      for await (const line of rl) {
        const type = /"type":"(token_usage_record|turn_context)"|"type":"event_msg","payload":\{"type":"(token_count)"/.exec(line.slice(0, 200));
        if (!type) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        const p = o.payload || {}, at = Date.parse(o.timestamp);
        if (type[1] === 'turn_context') model = p.model || model;
        else if (type[1]) { if (p.usage) answers.push({ at, model: p.model || model, u: p.usage, key: p.response_id }); }
        else if (p.info?.last_token_usage) {
          const u = p.info.last_token_usage;
          counts.push({ at, model, u, key: [p.info.total_token_usage?.total_tokens, u.total_tokens, u.output_tokens, u.cached_input_tokens].join(' ') });
        }
      }
    } catch { /* removed while reading */ } finally { stream.destroy(); }
    for (const { at, model: m, u, key } of answers.length ? answers : counts) {
      if (!(at >= since) || (key && seen.has(key))) continue;
      seen.add(key);
      const cached = u.cached_input_tokens || 0, write = u.cache_write_input_tokens || 0;
      const add = { input: Math.max(0, (u.input_tokens || 0) - cached - write), output: u.output_tokens || 0, cacheWrite: write, cacheRead: cached, messages: 1 };
      const day = ((result.days[dayKey(at)] ||= {})[m] ||= emptyTotals());
      for (const t of [day, ...(at >= now - 7 * 864e5 ? [result.week] : []), ...(at >= start.getTime() ? [result.today] : [])]) for (const k of Object.keys(add)) t[k] += add[k];
    }
  }
  return result;
}

module.exports = { codexHome, authFile, findCodex, readCodexIdentity, toLimits, fetchCodexLimits, summarizeCodex };
