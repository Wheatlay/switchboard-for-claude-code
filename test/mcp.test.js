'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { startMcpServer, registerIn, registerHook, registerWake, serverEntry, plain, forNotice } = require('../lib/mcp');
const wake = require('../lib/wake');
const { addSample, pace, fullAt, urgent } = require('../lib/limits');
const { AgentTracker, memoryLow } = require('../lib/agents');
const { forClaude, burnLine } = require('../lib/notices');

const ENTRY = serverEntry('C:/Code.exe', 'C:/x/mcp-proxy.js');

async function withServer(handlers, fn) {
  let url;
  const s = startMcpServer({ handlers, version: '1', onAddress: (u) => { url = u; } });
  const post = (body, headers = {}, to = url) => fetch(to, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  try {
    for (let i = 0; i < 50; i++) { try { await post({ jsonrpc: '2.0', method: 'x' }); break; } catch { await new Promise((r) => setTimeout(r, 20)); } }
    await fn(post, url);
  } finally { s.stop(); }
}
const call = (name, args) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });

test('mcp: handshake, tool list, calls and errors', () => withServer({
  accounts_status: async () => ({ accounts: [] }),
  switch_account: async (a) => (a.account === 'x' ? { error: 'No account' } : { status: 'planned' }),
}, async (post) => {
  const init = await (await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json();
  assert.strictEqual(init.result.protocolVersion, '2025-06-18');
  assert.strictEqual((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const list = await (await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  assert.deepStrictEqual(list.result.tools.map((x) => x.name), ['accounts_status', 'switch_account', 'continue_after_reset', 'compact_conversation']);
  const ok = await (await post(call('accounts_status', {}))).json();
  assert.deepStrictEqual(JSON.parse(ok.result.content[0].text), { accounts: [] });
  const missing = await (await post(call('switch_account', { account: 'P' }))).json();
  assert.match(missing.result.content[0].text, /Missing: reason, continue_with/);
  const bad = await (await post(call('switch_account', { account: 'x', reason: 'r', continue_with: 'c' }))).json();
  assert.strictEqual(bad.result.isError, true);
  assert.strictEqual((await (await post({ jsonrpc: '2.0', id: 3, method: 'nope' })).json()).error.code, -32601);
}));

test('mcp: refuses a wrong token, web pages and GET', () => withServer({}, async (post, url) => {
  const msg = { jsonrpc: '2.0', id: 1, method: 'ping' };
  assert.strictEqual((await post(msg, {}, url.slice(0, -1) + (url.endsWith('0') ? '1' : '0'))).status, 403);
  assert.strictEqual((await post(msg, {}, new URL('/', url).href)).status, 403);
  assert.strictEqual((await post(msg, { origin: 'https://example.com' })).status, 403);
  assert.strictEqual((await post(msg, {}, url.replace('127.0.0.1', 'localhost')).catch(() => ({ status: 403 }))).status, 403);
  assert.strictEqual((await fetch(url)).status, 405);
}));

test('mcp: registers itself, keeps the rest, leaves a foreign server of that name', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-mcp-')), '.claude.json');
  assert.strictEqual(registerIn(f, ENTRY), false); // no file: not created
  assert.strictEqual(fs.existsSync(f), false);
  const base = { oauthAccount: { a: 1 }, mcpServers: { other: { url: 'x' } } };
  fs.writeFileSync(f, JSON.stringify(base));
  assert.strictEqual(registerIn(f, ENTRY), true);
  assert.strictEqual(registerIn(f, ENTRY), false);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f)).mcpServers.switchboard, ENTRY);
  assert.strictEqual(registerIn(f, null), true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f)), base);
  fs.writeFileSync(f, JSON.stringify({ mcpServers: { switchboard: { url: 'http://mine' } } }));
  assert.strictEqual(registerIn(f, ENTRY), false);
  assert.strictEqual(registerIn(f, null), false);
});

test('mcp: texts from Claude become one safe line', () => {
  assert.strictEqual(plain('a\r\nb\tc', 50), 'a b c');
  assert.strictEqual(plain('abcdef', 4), 'abc…');
  assert.strictEqual(forNotice('limit [click](command:x).'), 'limit clickcommand:x');
});

test('hook: added once, removed without touching the others', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-mcp-')), 'settings.json');
  const base = { model: 'opus', hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'x' }] }], Stop: [] } };
  fs.writeFileSync(f, JSON.stringify(base));
  assert.strictEqual(registerHook(f, true), true);
  assert.strictEqual(registerHook(f, true), false);
  assert.strictEqual(JSON.parse(fs.readFileSync(f)).hooks.PostToolUse.length, 2);
  assert.strictEqual(registerHook(f, false), true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f)), base);
  fs.writeFileSync(f, '{"model":"opus"}');
  registerHook(f, true);
  registerHook(f, false);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f)), { model: 'opus' });
});

function proxy(url, messages) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(__dirname, '../lib/mcp-proxy.js')], { env: { ...process.env, SWITCHBOARD_MCP_URL: url } });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', () => resolve(out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))));
    p.stdin.end(messages.map((m) => JSON.stringify(m)).join('\n') + '\n');
  });
}
const list = { jsonrpc: '2.0', id: 2, method: 'tools/list' };

test('proxy: passes messages to the window', () => withServer({ accounts_status: async () => ({ ok: 1 }) }, async (post, url) => {
  const out = await proxy(url, [{ jsonrpc: '2.0', method: 'notifications/initialized' }, list, { ...call('accounts_status', {}), id: 3 }]);
  assert.strictEqual(out.find((m) => m.id === 2).result.tools.length, 4);
  assert.deepStrictEqual(JSON.parse(out.find((m) => m.id === 3).result.content[0].text), { ok: 1 });
}));

test('proxy: outside VS Code it connects, has no tools and the hook gets {}', async () => {
  for (const url of ['', 'https://example.com/x', 'http://127.0.0.1:1/abc']) {
    const out = await proxy(url, [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, list, { ...call('limit_notice', {}), id: 3 }]);
    assert.strictEqual(out.length, 3);
    assert.deepStrictEqual(out.find((m) => m.id === 2).result.tools, []);
    assert.strictEqual(out.find((m) => m.id === 3).result.content[0].text, '{}');
  }
});

test('pace: when the 5-hour limit runs out', () => {
  const min = 60e3, r5 = 300 * min;
  const at = (m, u5, r = r5) => ({ at: m * min, u5, u7: 0, r5: r });
  let s;
  for (const u of [at(0, 40), at(1, 41), at(10, 50), at(20, 60)]) s = addSample(s, u);
  assert.strictEqual(s.length, 3); // at most one per 3 minutes
  assert.strictEqual(fullAt(s, at(20, 60)), 60 * min);
  assert.strictEqual(fullAt(s, at(20, 60, 50 * min)), null); // another window
  assert.strictEqual(fullAt([at(0, 40, 30 * min)], at(20, 60, 30 * min)), null); // resets first
  assert.strictEqual(fullAt([at(0, 59)], at(20, 60)), null); // hardly moves
  assert.strictEqual(fullAt([at(16, 40)], at(20, 60)), null); // too short
  assert.strictEqual(pace([at(0, 59)], at(40, 60)).known, true); // slow, but known
  assert.strictEqual(pace([at(16, 40)], at(20, 60)).known, false);
  assert.strictEqual(addSample(s, at(75, 70)).length, 2); // older than an hour: dropped
});

test('pace: many agents started a moment ago count at once, and the limit that runs out first wins', () => {
  const min = 60e3, r5 = 200 * min, r7 = 5000 * min;
  const at = (m, u5, u7) => ({ at: m * min, u5, r5, u7, r7 });
  const quiet = [0, 10, 20, 30, 40].map((m) => at(m, 30, 90));
  const now = at(50, 60, 90); // 3% a minute for 10 minutes, after a quiet 40
  assert.ok(Math.abs(fullAt(quiet, now) / min - (50 + 40 / 3)) < 0.01);
  const w = urgent(quiet, now, 50 * min);
  assert.deepStrictEqual(w.map((x) => [x.label, x.level]), [['5-hour limit', 1]]); // weekly at 90% stands still
  assert.strictEqual(urgent(quiet, at(50, 75, 90), 50 * min)[0].level, 2);
  assert.strictEqual(fullAt([at(0, 5, 40)], at(20, 5, 60), 7), 60 * min); // weekly
  assert.deepStrictEqual(urgent([], at(0, 86, 96), 0).map((x) => [x.label, x.level]), [['weekly limit', 2], ['5-hour limit', 1]]); // unknown: percent
  assert.deepStrictEqual(urgent([], at(195, 99, 10), 195 * min), []); // resets in 5 minutes
});

test('agents: working until their report, an error or ten silent minutes', () => {
  const T0 = 1e12, a = new AgentTracker();
  const line = (id, type, message, more) => ({ isSidechain: true, sessionId: 's', agentId: id, type, timestamp: new Date(T0).toISOString(), message, ...more });
  const tool = (name) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', name }] });
  const result = { content: [{ type: 'tool_result' }] };
  for (const id of ['x', 'y', 'z', 'w']) a.note(line(id, 'user', { content: 'go' }));
  a.note({ ...line('main', 'user', {}), isSidechain: false });
  assert.strictEqual(a.running(T0), 4);
  a.note(line('x', 'assistant', { stop_reason: 'end_turn' }));
  a.note(line('z', 'assistant', {}, { isApiErrorMessage: true }));
  a.note(line('w', 'assistant', tool('SubagentHandback'))); a.note(line('w', 'user', result)); // the log goes on after the report
  a.note(line('y', 'assistant', tool('Bash'))); a.note(line('y', 'user', result));
  assert.strictEqual(a.running(T0), 1);
  a.note(line('w', 'user', { content: [{ type: 'text', text: 'one more thing' }] }));
  assert.strictEqual(a.running(T0), 2);
  assert.strictEqual(a.running(T0 + 11 * 60e3), 0);
});

test('agents: status with name, tokens counted once per answer, share, size and silence', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-agents-')), T0 = 1e12, a = new AgentTracker();
  fs.writeFileSync(path.join(dir, 'agent-x.meta.json'), JSON.stringify({ description: 'mould3: channel' }));
  const say = (id, m, mid, read) => a.note({ isSidechain: id !== 'main', agentId: id, sessionId: 's', type: 'assistant', timestamp: new Date(T0 + m * 60e3).toISOString(),
    message: { id: mid, model: 'claude-sonnet-5-6', stop_reason: 'tool_use', content: [], usage: { cache_read_input_tokens: read } } }, path.join(dir, `agent-${id}.jsonl`));
  say('x', 0, 'm1', 100e3); say('x', 0, 'm1', 100e3); say('x', 9, 'm2', 200e3); say('main', 9, 'm4', 100e3);
  assert.strictEqual(a.digest('s', T0 + 9 * 60e3), ''); // one agent: nothing to lead
  say('y', 4, 'm3', 100e3);
  for (let i = 0; i < 4; i++) a.note({ isSidechain: true, agentId: 'y', sessionId: 's', type: 'user', timestamp: new Date(T0 + 4 * 60e3).toISOString(), message: { content: [{ type: 'tool_result', is_error: true }] } });
  assert.strictEqual(a.digest('other', T0 + 9 * 60e3), '');
  assert.strictEqual(a.digest('s', T0 + 9 * 60e3), ['2 agent(s) working:',
    '- mould3: channel (sonnet-5-6): 9 min, 60% of the use, context 200k: large',
    '- y (sonnet-5-6): 5 min, 20% of the use, last 4 tool calls failed, silent for 5 min'].join('\n'));
  assert.match(a.digest('s', T0 + 16 * 60e3), /Ended since the last update: y \(no sign of life, 12 min\)/);
  assert.strictEqual(memoryLow(4e9, 32e9), '');
  assert.match(memoryLow(2 ** 30, 32 * 2 ** 30), /1\.0 of 32 GB free/);
  assert.strictEqual(a.digest('s', T0 + 16 * 60e3), ''); // told once
});

test('notice for Claude: time left, reset, agents and where to go', () => {
  const now = new Date(2026, 11, 30, 16, 45).getTime(), min = 60e3, other = { name: 'Work', pct: 15 };
  const w = (reset) => ({ label: '5-hour limit', pct: 62, at: now + 9 * min, reset: now + reset * min, level: 2 });
  assert.strictEqual(forClaude('trail 4', w(75), other, 8, now), 'trail 4: 62% of the 5-hour limit used, runs out in about 9 min at the current pace, resets at 18:00 (in 1 h 15 min). Little time: have your 8 running agent(s) commit or save what they have and stop, save your own progress. If much work remains, then call switch_account: Work has the most left (15% used).');
  const soon = forClaude('trail 4', w(15), other, 8, now);
  assert.match(soon, /resets at 17:00 \(in 15 min\)\. The reset is close: stay on this account/);
  assert.doesNotMatch(soon, /switch_account/);
  assert.strictEqual(burnLine('trail 4', { u5: 62, r5: now + 15 * min, u7: 40, r7: now + 3 * 1440 * min }, { rise: 42, minutes: 9 }, now + 9 * min, null, now), 'trail 4: 5-hour limit 62% (+42% in 9 min), about 9 min left at this pace, resets at 17:00 (in 15 min); weekly limit 40%, resets at 02.01.2027, 16:45 (in 3 d).');
});

test('wake: a waiting conversation gets the message, one line each, scripts never wait', async () => {
  const waiters = new wake.Waiters();
  let url;
  const s = startMcpServer({ handlers: {}, version: '1', onAddress: (u) => { url = u; }, onWait: (id, res) => waiters.add(id, res) });
  const until = async (f) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 20)); };
  const hook = (session, env = {}) => new Promise((resolve) => {
    const e = { ...process.env, SWITCHBOARD_MCP_URL: url, CLAUDE_CODE_ENTRYPOINT: 'claude-vscode', CLAUDE_PID: '1', ...env };
    const bash = process.platform === 'win32' ? ['C:/Program Files/Git/bin/bash.exe', 'bash'].find((b) => b === 'bash' || fs.existsSync(b)) : 'bash';
    const p = spawn(bash, ['-c', wake.COMMAND], { env: e });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve([code, err]));
    p.stdin.end(JSON.stringify({ session_id: session }));
  });
  try {
    await new Promise((r) => setTimeout(r, 100));
    assert.deepStrictEqual(await hook('a', { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }), [0, '']); // claude -p
    assert.deepStrictEqual(await hook('a', { SWITCHBOARD_MCP_URL: '' }), [0, '']); // outside VS Code
    assert.strictEqual(waiters.send('a', 'x'), false);
    const first = hook('a');
    await until(() => waiters.has('a'));
    const second = hook('a');
    assert.deepStrictEqual(await first, [0, '']); // replaced by the next turn's, wakes nobody
    await until(() => waiters.has('a'));
    waiters.send('a', '[Switchboard] Zażółć "gęślą" $HOME');
    assert.deepStrictEqual(await second, [2, '[Switchboard] Zażółć "gęślą" $HOME']);
    const last = hook('b');
    await until(() => waiters.has('b'));
    waiters.releaseAll();
    assert.deepStrictEqual(await last, [0, '']);
    assert.strictEqual((await fetch(url.slice(0, -1) + 'x/wait', { method: 'POST', body: '{}' })).status, 403);
  } finally { s.stop(); }
});

test('wake: only conversations with a running process count as open', () => {
  const dirs = ['a', 'b'].map((n) => fs.mkdtempSync(path.join(os.tmpdir(), `switchboard-${n}-`)));
  const write = (dir, pid, o) => fs.writeFileSync(path.join(dir, 'sessions', `${pid}.json`), JSON.stringify({ pid, ...o }));
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  try {
    assert.strictEqual(wake.liveSessions(dirs), null); // a version without these files
    fs.mkdirSync(path.join(dirs[1], 'sessions'));
    assert.strictEqual(wake.liveSessions(dirs).size, 0); // nothing is open
    write(dirs[1], process.pid, { sessionId: 'open', entrypoint: 'claude-vscode' });
    write(dirs[1], gone, { sessionId: 'closed', entrypoint: 'claude-vscode' });
    write(dirs[1], process.ppid, { sessionId: 'script', entrypoint: 'sdk-cli' });
    assert.deepStrictEqual([...wake.liveSessions(dirs)], ['open']);
  } finally { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); }
});

test('wake: the hook of a process that is gone takes no message and is let go', () => {
  const waiters = new wake.Waiters();
  const res = () => ({ ended: false, on() {}, end() { this.ended = true; } });
  const dead = res(), live = res();
  waiters.add('closed', dead, String(spawnSync(process.execPath, ['-e', '']).pid));
  waiters.add('open', live, String(process.pid));
  assert.strictEqual(waiters.has('closed'), false);
  assert.strictEqual(waiters.has('open'), true);
  assert.deepStrictEqual([dead.ended, live.ended], [true, false]);
});

test('agents: closing a conversation ends its agents and commands, not those of others', () => {
  const t = new AgentTracker();
  const at = new Date().toISOString();
  for (const s of ['closed', 'open']) {
    t.note({ type: 'user', isSidechain: true, agentId: `a-${s}`, sessionId: s, timestamp: at, message: { content: 'do it' } });
    t.note({ type: 'user', sessionId: s, timestamp: at, toolUseResult: { backgroundTaskId: `c-${s}` }, message: { content: [] } });
  }
  assert.deepStrictEqual([...t.sessions()].sort(), ['closed', 'open']);
  t.end('closed');
  assert.strictEqual(t.running(), 1);
  assert.deepStrictEqual([t.heldBy('closed'), t.heldBy('open')], [0, 2]);
  assert.strictEqual(t.list().find((a) => a.id === 'a-closed').state, 'stopped');
});

test('wake: the hook moves itself to the background before it waits', () => {
  // Without this line a hook that Claude Code runs in the foreground holds up the conversation.
  const line = wake.COMMAND.match(/echo '([^']+)'; m=/)[1];
  const j = JSON.parse(line);
  assert.strictEqual(j.async, true);
  assert.ok(j.asyncTimeout > 86400e3 && j.asyncTimeout < 2 ** 31);
  assert.ok(wake.COMMAND.indexOf('echo') < wake.COMMAND.indexOf('curl'));
});

test('agents: working agents and background commands hold a conversation', () => {
  const { AgentTracker } = require('../lib/agents');
  const tr = new AgentTracker();
  const at = new Date().toISOString();
  const user = (content, extra) => ({ type: 'user', sessionId: 's', timestamp: at, message: { role: 'user', content }, ...extra });
  for (const id of ['b1', 'b2', 'b3']) tr.note(user([{ type: 'tool_result' }], { toolUseResult: { backgroundTaskId: id } }));
  tr.note(user([{ type: 'text', text: 'go' }], { isSidechain: true, agentId: 'a1' }));
  assert.deepStrictEqual([tr.heldBy('s'), tr.heldBy('other')], [4, 0]);
  tr.note(user('<task-notification>\n<task-id>b1</task-id>\n<status>completed</status></task-notification>'));
  tr.note({ type: 'assistant', sessionId: 's', timestamp: at, message: { content: [{ type: 'tool_use', name: 'TaskStop', input: { task_id: 'b2' } }] } });
  assert.strictEqual(tr.heldBy('s'), 2);
});

test('wake: only a process this one started counts as its own', async () => {
  const child = spawn(process.execPath, ['-e', "const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},20000)']);console.log(c.pid);setTimeout(()=>{},20000)"]);
  const grandchild = await new Promise((r) => child.stdout.once('data', (d) => r(String(d).trim())));
  try {
    assert.deepStrictEqual(await Promise.all([wake.startedHere(String(child.pid)), wake.startedHere(grandchild), wake.startedHere('1;x'), wake.startedHere(undefined)]), [true, false, false, false]);
  } finally { process.kill(Number(grandchild)); child.kill(); }
});

test('wake: its hooks are added and removed next to others', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-wake-')), 'settings.json');
  const own = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'mine' }] }] }, model: 'x' };
  fs.writeFileSync(f, JSON.stringify(own));
  assert.strictEqual(registerWake(f, true), true);
  assert.strictEqual(registerWake(f, true), false);
  const j = JSON.parse(fs.readFileSync(f));
  assert.deepStrictEqual([j.hooks.Stop.length, j.hooks.SessionStart.length], [2, 1]);
  assert.strictEqual(registerWake(f, false), true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f)), own);
});
