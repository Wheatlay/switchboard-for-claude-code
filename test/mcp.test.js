'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { startMcpServer, registerIn, registerHook, serverEntry, plain, forNotice } = require('../lib/mcp');
const { addSample, fullAt } = require('../lib/limits');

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
  assert.strictEqual(fullAt([at(15, 40)], at(20, 60)), null); // too short
  assert.strictEqual(addSample(s, at(75, 70)).length, 2); // older than an hour: dropped
});
