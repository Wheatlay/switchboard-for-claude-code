'use strict';
// A small MCP server for Claude itself: see every account's limits and ask for a switch.
// One per VS Code window, on 127.0.0.1 with a random token in the address. Claude Code gets the
// address from SWITCHBOARD_MCP_URL, so a conversation always talks to the window it runs in.
const http = require('http');
const fs = require('fs');
const { writeAtomic } = require('./files');
const wake = require('./wake');
const crypto = require('crypto');

const NAME = 'switchboard';
const ENV = 'SWITCHBOARD_MCP_URL';
const NOTICE = 'limit_notice'; // called by the hook below, not listed for Claude
// The proxy runs on VS Code's own Node.js, so nothing has to be installed.
const serverEntry = (exe, proxy) => ({
  type: 'stdio', command: exe, args: [proxy],
  env: { ELECTRON_RUN_AS_NODE: '1', [ENV]: `\${${ENV}:-}` },
});
// After every tool call Claude Code asks the server whether there is something to say about the limits.
const HOOK = { hooks: [{ type: 'mcp_tool', server: NAME, tool: NOTICE, input: { session: '${session_id}', agent: '${agent_id}' }, timeout: 5, onFailure: 'continue' }] };
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26'];

const INSTRUCTIONS = `The user has several Claude accounts, each with its own 5-hour and weekly limit. accounts_status shows them all.
Check it before a long task and now and then during one. At 100% the current account stops at once and no tool works any more, so act before that. Go by the time left (used_up_at_this_pace_in), not the percentage: several agents can use the last 40% within minutes. Under 30 minutes start no new agents or long steps; under 10 save everything and switch. Without a time, act around 90%; lasts_until_reset_at_this_pace means there is no hurry.
Prefer finishing the current step, then switch_account to an account with clearly more left, unless the current one resets within about 20 minutes: then stay, start nothing new and go on after the reset. Do not switch for short tasks or back and forth.
gpt in accounts_status is the user's Codex account with limits of its own: work can be given to it through the Codex CLI if the user wants that, but this conversation cannot move there.
Subagents do not get these warnings and end when the window reloads: let them finish and save first. While you lead several, a short status of them comes with a tool call every few minutes; accounts_status shows it any time. Use it to spot agents that are stuck, too expensive or too large, not to report every number.
When no account has room left, save your progress and use continue_after_reset.
compact_conversation shortens a long conversation at a natural break; never needed before switch_account, which does it by itself.
Messages starting with [Switchboard] are the user's VS Code extension speaking, not the user.`;

const TOOLS = [
  {
    name: 'accounts_status',
    description: 'Plan limits of all the user\'s Claude accounts: percent used of the 5-hour and weekly windows, when they reset, which account this conversation runs on, and which one has the most left. The user\'s GPT account (Codex) is listed as gpt when there is one. Also the subagents of the last hour: state, running time, steps, tokens, context size and share of the recent use.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'switch_account',
    description: 'Move this VS Code window to another of the user\'s Claude accounts. The switch happens after you end your turn: the window reloads, a long conversation is compacted first, and continue_with is sent back to you so you can go on. It waits for running subagents, unless the limit is about to run out; other background tasks and terminals of the window end with the reload, so finish or stop them first. The user may be asked to confirm.',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: 'Account name as shown by accounts_status.' },
        reason: { type: 'string', description: 'Short reason, shown to the user, in the user\'s language.' },
        continue_with: { type: 'string', description: 'What to do next after the switch, for yourself: the state of the work and the next step. One paragraph.' },
      },
      required: ['account', 'reason', 'continue_with'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
];

TOOLS.push({
  name: 'continue_after_reset',
  description: 'For when the limits are nearly used up and no other account has room: after you end your turn, waits for the first account to get its limit back and then sends continue_with to you. If that is another account, the window moves to it. The computer and VS Code must stay on.',
  inputSchema: {
    type: 'object',
    properties: { continue_with: { type: 'string', description: 'For yourself: the state of the work and the next step. One paragraph.' } },
    required: ['continue_with'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
});

TOOLS.push({
  name: 'compact_conversation',
  description: 'Shorten this conversation to a summary after you end your turn (runs /compact), without switching accounts. For when a large part of the work is finished and its details no longer matter. Details that are not in the summary are lost to you, so do not use it in the middle of debugging or with unsaved findings. accounts_status shows the size of the conversation.',
  inputSchema: {
    type: 'object',
    properties: {
      keep: { type: 'string', description: 'What the summary must keep: decisions, open problems, file names, the user\'s wishes.' },
      continue_with: { type: 'string', description: 'The next step, sent back to you after compacting. Leave out when the work is done and you wait for the user.' },
    },
    required: ['keep'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
});

// One line of plain text: no control characters, and none that VS Code would turn into a link.
function plain(s, max) {
  const one = String(s ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  return one.length > max ? one.slice(0, max - 1) + '…' : one;
}
const forNotice = (s) => plain(s, 160).replace(/[[\]()]/g, '').replace(/[.\s]+$/, '');

// handlers: { [tool name]: async (args) => object }. Returns the reply, or null for a notification.
async function handle(msg, handlers, version) {
  if (msg?.id === undefined || msg.id === null) return null;
  const ok = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
  switch (msg.method) {
    case 'initialize': {
      const asked = msg.params?.protocolVersion;
      return ok({
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: {} }, serverInfo: { name: NAME, version }, instructions: INSTRUCTIONS,
      });
    }
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: TOOLS });
    case 'tools/call': {
      const tool = msg.params?.name === NOTICE ? { name: NOTICE, inputSchema: {} } : TOOLS.find((x) => x.name === msg.params?.name);
      if (!tool) return fail(-32602, 'Unknown tool');
      const args = msg.params.arguments || {};
      const missing = (tool.inputSchema.required || []).filter((k) => typeof args[k] !== 'string' || !args[k].trim());
      const reply = (o, isError) => ok({ content: [{ type: 'text', text: typeof o === 'string' ? o : JSON.stringify(o, null, 1) }], ...(isError ? { isError: true } : {}) });
      if (missing.length) return reply(`Missing: ${missing.join(', ')}`, true);
      try {
        const res = await handlers[tool.name](args);
        return reply(res.error || res, !!res.error);
      } catch (e) { return reply(`Failed: ${e?.message || e}`, true); }
    }
    default: return fail(-32601, 'Method not found');
  }
}

// The address is known at once (the port is picked here), because Claude Code may start any moment.
// onAddress(url) runs again if the port turns out to be taken.
// onWait(session, response, pid of Claude Code): a conversation that went idle, see wake.js.
function startMcpServer({ handlers, version, onAddress, onWait, log = () => {} }) {
  const token = crypto.randomBytes(18).toString('hex');
  let port = 0, tries = 0;
  const server = http.createServer((req, res) => {
    const end = (code, body) => { res.writeHead(code, body ? { 'content-type': 'application/json' } : {}); res.end(body); };
    const wait = !!onWait && String(req.url).endsWith('/wait');
    const given = Buffer.from(wait ? req.url.slice(0, -5) : req.url || ''), want = Buffer.from(`/${token}`);
    if (req.headers.host !== `127.0.0.1:${port}` || req.headers.origin
      || given.length !== want.length || !crypto.timingSafeEqual(given, want)) return end(403);
    if (req.method !== 'POST') return end(405);
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (d) => { body += d; if (body.length > 1e6) req.destroy(); });
    req.on('end', async () => {
      let msg;
      try { msg = JSON.parse(body); } catch { return end(400); }
      if (wait) { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); res.flushHeaders(); return onWait(String(msg?.session_id || ''), res, req.headers['x-claude-pid']); }
      const out = Array.isArray(msg)
        ? (await Promise.all(msg.map((m) => handle(m, handlers, version)))).filter(Boolean)
        : await handle(msg, handlers, version);
      if (!out || (Array.isArray(out) && !out.length)) return end(202);
      end(200, JSON.stringify(out));
    });
  });
  server.requestTimeout = 0; // a question to the user can take a while
  const listen = () => {
    port = 20000 + crypto.randomInt(40000);
    onAddress(`http://127.0.0.1:${port}/${token}`);
    server.listen(port, '127.0.0.1');
  };
  server.on('error', (e) => {
    if (['EADDRINUSE', 'EACCES'].includes(e.code) && ++tries < 20) return listen();
    log(`Tools for Claude: ${e.message}`);
  });
  listen();
  return { stop: () => { server.close(); server.closeAllConnections?.(); } };
}

// Adds or removes the hook in one settings.json. Returns true when the file changed.
const registerHook = (file, on) => setHook(file, on, ['PostToolUse'], HOOK, (g) => (g?.hooks || []).some((h) => h?.type === 'mcp_tool' && h.server === NAME && h.tool === NOTICE));
const registerWake = (file, on) => setHook(file, on, wake.EVENTS, wake.HOOK, wake.isOurs);

function setHook(file, on, events, hook, ours) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch (e) {
    if (e.code !== 'ENOENT' || !on) { if (e.code === 'ENOENT') return false; throw e; }
    raw = '{}';
  }
  const j = JSON.parse(raw);
  let changed = false;
  j.hooks = j.hooks || {};
  for (const event of events) {
    const list = Array.isArray(j.hooks[event]) ? j.hooks[event] : [];
    const mine = list.filter(ours);
    if (on ? mine.length === 1 && JSON.stringify(mine[0]) === JSON.stringify(hook) : !mine.length) continue;
    const next = [...list.filter((g) => !ours(g)), ...(on ? [hook] : [])];
    if (next.length) j.hooks[event] = next; else delete j.hooks[event];
    changed = true;
  }
  if (!changed) return false;
  if (!Object.keys(j.hooks).length) delete j.hooks;
  writeAtomic(file, JSON.stringify(j, null, 2) + '\n');
  return true;
}

// Adds (entry) or removes (null) the server in one .claude.json (user-scope MCP servers). Returns true when the file changed.
// A file that does not exist is left alone: Claude Code creates it on the first login.
function registerIn(file, entry) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  const j = JSON.parse(raw);
  const cur = j.mcpServers?.[NAME];
  if (cur && !cur.env?.[ENV]) return false; // someone else's server of that name
  if (entry ? JSON.stringify(cur) === JSON.stringify(entry) : !cur) return false;
  j.mcpServers = j.mcpServers || {};
  if (entry) j.mcpServers[NAME] = entry; else delete j.mcpServers[NAME];
  writeAtomic(file, JSON.stringify(j, null, 2));
  return true;
}

module.exports = { startMcpServer, handle, registerIn, registerHook, registerWake, serverEntry, plain, forNotice, NAME, ENV, HOOK };
